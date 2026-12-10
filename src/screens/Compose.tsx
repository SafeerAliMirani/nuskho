import { useEffect, useMemo, useRef, useState } from 'react'
import { db, uid, nextToken, doctorDrugs, usageCounts, lastVisit, patientCode, similarDrugs, grantDiscount, listSets, saveSet, deleteSet, correctPatient } from '../db'
import { formulary, labTests, adviceList } from '../data/formulary'
import { sosReasons } from '../data/sos'
import { seedDiagnoses } from '../data/specialty'
import Vitals from '../ui/Vitals'
import { profile, chargesFee } from '../profile'
import { toSindhi, splitBrand } from '../data/translit'
import { searchDictionary, dictLine, type DictEntry } from '../data/dictionary'
import { printSlip } from '../print/print'
import { doctorById, multiRoom, visitDoctorId } from '../doctors'
import { sendOn, unsend, incoming, sendTargets, destinationEn, type Incoming } from '../refer'
import { filled } from '../data/vitals'
import { IcBook, IcPill, IcPrint, IcUser, FormIcon } from '../ui/art'
import { SlipPreview } from '../ui/SlipPreview'
import { CareLine, flushCare } from '../ui/CareLine'
import { Note } from '../ui/Note'
import { signal } from '../ui/bus'
import Bell from '../ui/Bell'
import Tour from '../ui/Tour'
import { tourFor, tourSeen } from '../tour'
import { whoFor, printedCount } from '../patient'
import { dxList, dxPatch, toggleDx, hasDx, dxText, dxSd } from '../dx'
import { FixPatient } from '../ui/FixPatient'
import { role, can, ROLE_NAME } from '../roles'
import { warmPlan, planSheets } from '../print/paginate'
import { notePrinted, printerLikelyCold } from '../safety'
import { whyItFailed } from '../fail'
import { sameMolecule } from '../data/who'
import { lineIsEmpty, linesReady, freezeLines, slipDataFor, drugFromShelf, slipDoctorMissing, printedStamp, vitalsBlocker, snapFor , docFor, amendCopy} from '../rx'
import { courseCheck } from '../course'
import { isChild } from '../data/vitals'
import type { Visit, Patient, RxLine, Drug, RxSet } from '../types'
import { sideMatters, TIMES, timeEnFor } from '../data/forms'

/** 0 → 1 → 2 → ½ → 0. "2 tablets" is routine for adult paracetamol; without it
 *  the doctor reaches for his pad, and after three reaches he stops opening the app. */
const cycle = (n: number) => (n === 0 ? 1 : n === 1 ? 2 : n === 2 ? 0.5 : 0)
/**
 * When to come back, said the way a doctor says it out loud. Free text is
 * beside them for everything else, and whatever is typed prints exactly as
 * typed: this line is a sentence to a patient, not a stored date.
 */
const NEXT_VISIT = ['in 3 days', 'in 5 days', 'in 1 week', 'in 2 weeks', 'in 1 month',
                    'only if it gets worse']

// The empty-line rule, the freezing loop and the SlipData builder all moved to
// rx.ts on 11 Aug 2026, when the second doctor's screen (building.ts) started
// prescribing too. One literal each, shared by both paths, watched by the
// literal-comparison test in refer.test.ts. This screen keeps only the UI.
const isEmpty = lineIsEmpty

export default function Compose({ visitId, onDone, onBack }: {
  visitId: string; onDone: () => void; onBack: () => void
}) {
  const [visit, setVisit] = useState<Visit | null>(null)
  const [pt, setPt] = useState<Patient | null>(null)
  /**
   * THE STARTING GRID MUST BE THE ONE THIS DOCTOR WILL ACTUALLY GET.
   *
   * This was seeded with our sample formulary for every clinic, and then
   * replaced a moment later by `doctorDrugs()`, which for a doctor who has been
   * through setup returns HIS list and ours not at all. So for the first frames
   * of every visit a set-up clinic was shown medicines that are not on its
   * list, and a tap inside that window added a line whose drug then vanished.
   * At print time freeze() found nothing to copy and wrote a snapshot of empty
   * strings, and the slip came out with a numbered row, a dose, a day count and
   * NO MEDICINE NAME.
   *
   * The initial value now matches what the load will return, so the grid never
   * offers something it is about to take away. The guard below catches the case
   * anyway, because a blank medicine on a prescription must be impossible by
   * two routes, not one.
   */
  const [all, setAll] = useState<Drug[]>(() => (profile().ready ? [] : formulary))
  const [use, setUse] = useState<Record<string, number>>({})
  const [prev, setPrev] = useState<Visit | null>(null)
  const [inc, setInc] = useState<Incoming | null>(null)
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  /** Read once when this patient is opened, not on every keystroke: it is a
   *  clock, and re-reading it while he taps doses would flicker. */
  const [cold, setCold] = useState(() => printerLikelyCold())
  const [flash, setFlash] = useState<number | null>(null)
  const [nearMiss, setNearMiss] = useState<{ text: string; near: Drug[] } | null>(null)
  const [repeatMsg, setRepeatMsg] = useState('')
  const [err, setErr] = useState('')
  /** A write that the disk refused. Separate from `err`, which is the printer:
   *  they are different problems with different next actions, and a doctor who
   *  is told "check the paper" when the disk is full does the wrong thing. */
  const [saveErr, setSaveErr] = useState('')
  const [sets, setSets] = useState<RxSet[]>([])
  const [naming, setNaming] = useState('')
  /**
   * THE PRESCRIPTION SCREEN TEACHES ITSELF, ONCE.
   *
   * Five of the doctor's tour steps describe THIS screen, and they used to run
   * over the queue where none of their controls exist. The ring vanished for
   * the middle of the tour and it read as broken, which is exactly how Safeer
   * described it. They run here now, the first time he opens a patient, with
   * every step ringing something in front of him.
   */
  const [tour, setTour] = useState(false)
  const [fixOpen, setFixOpen] = useState(false)
  const [dxTyped, setDxTyped] = useState('')
  const [dxFull, setDxFull] = useState('')
  const [fixPrinted, setFixPrinted] = useState(0)

  // The single source of truth between renders. Two quick taps used to read the
  // same stale copy and the second overwrote the first — which is what put the
  // prescription out of order. Every mutation now goes through this ref.
  const cur = useRef<Visit | null>(null)
  const rows = useRef<(HTMLDivElement | null)[]>([])

  useEffect(() => {
    (async () => {
      const v = await db.visits.get(visitId); if (!v) return
      cur.current = v; setVisit(v)
      const p = (await db.patients.get(v.patientId)) ?? null
      setPt(p)
      // drugs and usage arrive TOGETHER, in one commit, so the frozen grid
      // below freezes an order that already has the counts in it. Awaiting
      // them one after the other froze an alphabetical grid every visit.
      const [ds, uc, ss] = await Promise.all([doctorDrugs(formulary), usageCounts(), listSets()])
      setAll(ds); setUse(uc); setSets(ss)
      if (p) setPrev((await lastVisit(p.id, v.id)) ?? null)
      setInc(await incoming(v))
      // after the screen has something on it to point at, never before
      if (!tourSeen(role(), 'compose') && tourFor(role(), 'compose').length > 0) {
        setTimeout(() => setTour(true), 500)
      }
    })()
  }, [visitId])

  const drugs = useMemo(() => Object.fromEntries(all.map(d => [d.id, d])), [all])

  /** His list, or the starting list for his field until he has edited one. */
  const myDx = useMemo(() => {
    const p = profile()
    return p.dx.length ? p.dx : seedDiagnoses(p.specialty)
  }, [])

  /**
   * Chip positions are FIXED once the visit opens and never re-sorted while he
   * works. If the grid moved under his finger he would add the wrong medicine
   * and never see it.
   *
   * But "fixed" was implemented with a dependency array that was the literal
   * string 'once' either way, so the memo settled on the very first render —
   * the one where the usage counts had not arrived yet and `use` was still {}.
   * The grid was therefore alphabetical for every patient, all evening, and
   * nothing on screen said so. `all` and `use` are now loaded together and the
   * freeze is done honestly, with a ref.
   */
  const frozen = useRef<Drug[] | null>(null)
  const ordered = useMemo(() => {
    // Once frozen, the order NEVER re-sorts this visit. A medicine the doctor
    // types mid-consultation is APPENDED to the end, where his eye already is,
    // instead of the whole grid reshuffling by usage under his finger.
    if (frozen.current) {
      if (all.length > frozen.current.length) {
        const have = new Set(frozen.current.map(d => d.id))
        frozen.current = [...frozen.current, ...all.filter(d => !have.has(d.id))]
      }
      return frozen.current
    }
    if (!all.length) return all
    const list = [...all].sort((a, b) =>
      (use[b.id] ?? 0) - (use[a.id] ?? 0) || a.brand.localeCompare(b.brand))
    frozen.current = list
    return list
  }, [all, use])
  const grid = useMemo(() => {
    const s = q.trim().toLowerCase()
    return ordered.filter(d => !s || d.brand.toLowerCase().includes(s) || d.generic.toLowerCase().includes(s))
  }, [ordered, q])

  // Work out the sheet layout while the doctor is still choosing, not when he
  // taps PRINT. On a twelve-medicine slip the fitting pass is close to a second,
  // and that second must not sit between the tap and the paper.
  // NOTE: every hook must stay ABOVE the early return below. Putting this one
  // under it made React render a different number of hooks once a visit loaded,
  // which blanked the whole screen.
  useEffect(() => {
    if (!visit || !pt || !visit.lines.length) return
    const t = setTimeout(() => {
      try { warmPlan(slipData()) } catch { /* the print path recomputes */ }
    }, 350)
    return () => clearTimeout(t)
  }, [visit, pt, drugs])

  /**
   * A READING TAKEN AT THE DOOR, WHILE THIS SCREEN IS ALREADY OPEN.
   *
   * The paper was never in danger: `freeze()` goes through `apply()`, which
   * re-reads the live row before the slip is built, so a blood pressure typed
   * at the desk after the doctor opened the patient still printed. But it did
   * not APPEAR, and the doctor is looking at the screen while he decides. The
   * compounder's whole job is to have that number ready before the patient sits
   * down; a number that only shows up on the paper afterwards is a number taken
   * too late to be worth taking.
   *
   * `nuskho:refresh` is raised by the wire when a phone writes; the slow tick
   * covers a second window on this machine, which raises nothing. Re-reading is
   * safe now that the vitals boxes hold what is being typed for a moment and a
   * half: before that, a refresh landing mid-keystroke would have wiped the
   * box, which is the same fault this pass started with.
   */
  useEffect(() => {
    const again = () => { reload().catch(() => { /* the next tick tries again */ }) }
    window.addEventListener('nuskho:refresh', again)
    const t = setInterval(again, 6000)
    return () => { window.removeEventListener('nuskho:refresh', again); clearInterval(t) }
  }, [visitId])   // eslint-disable-line react-hooks/exhaustive-deps

  /* THE SLIP THAT WILL NOT FIT ON THE PAPER.
     The fitter does its best and then prints what it has, and `.page` is
     overflow:hidden, so the bottom of the last sheet is simply not on the
     sheet that comes out — the tests and the advice live down there.
     This was first written as a confirm() on the print tap. Twice wrong: a
     suppressed or silently dismissed dialog returns false, so PRINT would do
     NOTHING AT ALL with no error and no paper (see Pharmacy.tsx on why this
     app does not use prompt()); and it told the doctor at the one moment he
     cannot act on it. It is a line above the button now, beside the cold
     printer hint, which he can read and then shorten the advice. */
  const [tooLong, setTooLong] = useState(false)
  useEffect(() => {
    let live = true
    // The visit arrives a moment before the patient does. Measuring the slip
    // in that moment read a name off nobody and took the whole room down,
    // on any draft that already had a medicine on it.
    if (!pt || !visit?.lines.length) { setTooLong(false); return }
    planSheets(slipData()).then(pl => { if (live) setTooLong(!!pl.cramped) })
      .catch(() => { if (live) setTooLong(false) })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visit, pt])

  if (!visit || !pt) return <div className="pane">…</div>
  const locked = !!visit.printedAt

  /** Re-read from the database — used after a write that did not go through apply(). */
  async function reload() {
    const v = await db.visits.get(visitId)
    if (v) { cur.current = v; setVisit(v) }
  }

  /**
   * THE ROOM AND THE COUNTER WRITE TO THE SAME ROW.
   *
   * This used to `put()` the whole visit, rebuilt from a copy taken when the
   * screen opened. Every counter-side action is a partial update on that same
   * row: a blood pressure typed at the door, a fee corrected, a refund marked
   * handed back, a patient closed. So one dose tap in the room silently undid
   * whatever the desk had done since — and the worst case is not theoretical:
   * the compounder marks a refund paid, the doctor taps a dose, `refundedAt`
   * disappears, the refund reappears at the counter, and the patient is paid
   * twice.
   *
   * Compose now writes ONLY the fields it owns, as a patch, inside a
   * transaction. Everything else on the row is left exactly as it was found.
   *
   * VITALS AND STATUS ARE DELIBERATELY NOT IN THIS LIST. Both are written by
   * the desk and by phones on the building's wire while this screen is open —
   * a blood pressure taken at the door, a patient closed as left. Blanket
   * re-writing them from this screen's copy silently erased whatever arrived
   * after the visit opened: a dose tap deleted a BP, and a closed visit came
   * back to life. Vitals now merge against the LIVE row (see saveVitals), and
   * status changes only in the explicit print path.
   */
  const MINE = ['lines', 'diagnosis', 'diagnoses', 'tests', 'advice', 'nextVisit'] as const

  /**
   * AND WHEN THE WRITE REFUSES, THE SCREEN MUST STOP LOOKING RIGHT.
   *
   * The screen was moved first and the record written second, with no catch.
   * That order is correct: a dose chip that waits for a disk before it lights
   * up feels broken, and the doctor taps it again. But on a refusal the two
   * never came back together. The chip stayed lit, the record still said twice
   * a day, and the only person who could have noticed had been shown the
   * opposite. He then prints, and `freeze()` copies what is on the screen onto
   * paper while the stored visit says something else, so the slip in the
   * patient's hand and the record of what was prescribed disagree for ever.
   *
   * So a refusal puts the screen back to what is actually stored and says so.
   * Losing the tap is annoying. Keeping it is a lie with a patient attached.
   *
   * It answers false rather than throwing, because most callers are a tap on a
   * chip with nothing waiting on the result, and a throw there becomes the
   * anonymous "something went wrong" band on top of the sentence written here.
   * One clear message beats two. The callers that must not carry on regardless,
   * printing above all, read the answer.
   *
   * TWO REFUSALS ARE THIS SCREEN'S OWN, NOT THE DISK'S. A row that is gone used
   * to return quietly and report success, so the print went ahead for a visit
   * with no record. And nothing here looked at `printedAt`: this screen learns
   * that the phone has printed only when it next reloads, and a dose tapped in
   * that gap wrote fresh lines with no snapshot over the frozen ones. Both now
   * refuse, in their own words, because the general sentence for a failed
   * write ends "press it once more" and that is wrong advice for either.
   */
  async function apply(fn: (v: Visit) => Visit): Promise<boolean> {
    const before = cur.current!
    const next = fn(before)
    cur.current = next
    setVisit(next)
    // an object, so the compiler follows a value set inside the transaction
    const refused: { why: '' | 'gone' | 'printed' } = { why: '' }
    try {
      await db.transaction('rw', db.visits, async () => {
        const live = await db.visits.get(next.id)
        if (!live) { refused.why = 'gone'; throw new Error('This visit was removed on another screen.') }
        if (live.printedAt) {
          refused.why = 'printed'
          throw new Error('This prescription has already been printed. Amend it on a new slip.')
        }
        const patch: Partial<Visit> = {}
        for (const k of MINE) (patch as Record<string, unknown>)[k] = (next as unknown as Record<string, unknown>)[k]
        await db.visits.update(next.id, patch)
        // keep our copy honest about the fields the counter owns
        cur.current = { ...live, ...patch }
        setVisit(cur.current)
      })
      setSaveErr('')
      return true
    } catch (e) {
      console.error('[nuskho] the prescription was not saved', e)
      // back to the last thing that is really on the disk, so what he is
      // looking at and what would print are the same thing again
      cur.current = before
      setVisit(before)
      if (refused.why === 'printed') {
        // Not back to `before`, which is the unprinted draft: back to the row
        // as it now stands, so the screen locks and offers Amend.
        await reload().catch(() => { /* the six second tick reads it again */ })
        setSaveErr('This prescription has already been printed. Amend it on a new slip.')
      } else if (refused.why === 'gone') {
        setSaveErr('This visit was removed on another screen. Go back to the queue.')
      } else {
        setSaveErr(whyItFailed(e, 'That change was not saved'))
      }
      return false
    }
  }

  /**
   * Vitals merge against the LIVE row, never replace it. The value this screen
   * holds may be minutes old, and the compounder may have written a BP from
   * the door or a phone since. What the doctor typed here wins for the fields
   * he touched; everything else on the live row survives. An emptied field is
   * an intentional deletion and is honoured.
   */
  async function saveVitals(nv: Record<string, string>) {
    await db.transaction('rw', db.visits, async () => {
      const live = await db.visits.get(visitId)
      if (!live) return
      const merged: Record<string, string> = { ...(live.vitals ?? {}) }
      const before = cur.current?.vitals ?? {}
      for (const k of new Set([...Object.keys(nv), ...Object.keys(before)])) {
        const v = (nv[k] ?? '').trim()
        if (v) merged[k] = v
        else if (before[k] !== undefined && !nv[k]) delete merged[k]
      }
      await db.visits.update(visitId, { vitals: merged })
      cur.current = { ...live, vitals: merged }
      setVisit(cur.current)
    })
  }

  /* THE CARE LINE. The allergy is the patient's and outlives this token; the
     pregnancy is this visit's and does not. Both are written straight through
     rather than into the visit draft, because neither is part of what MINE
     owns and a stale copy of the prescription must never drag them back. */
  async function saveAlert(a: string | undefined) {
    if (!pt) return
    await db.patients.update(pt.id, { alert: a })
    setPt({ ...pt, alert: a })
    // the preview reads the patient, and the preview's effect watches the
    // visit, so nudge it: what "What will print" shows must be what prints
    cur.current = { ...cur.current! }
    setVisit(cur.current)
  }
  async function savePregnant(b: boolean) {
    await db.visits.update(visitId, { pregnant: b || undefined })
    if (cur.current) { cur.current = { ...cur.current, pregnant: b || undefined }; setVisit(cur.current) }
  }

  /* THE DIAGNOSES. `toggleDx` answers null when the cap is reached, which is
     the one case that must not be silent: a doctor whose fifth tap did
     nothing at all concludes the chip is broken, not that he has four. */
  const picked = dxList(visit)

  function pickDx(d: string) {
    const next = toggleDx(cur.current!, d)
    if (!next) { setDxFull('Four is the most a slip carries. Take one off first. \u2014 پرچي تي وڌ ۾ وڌ 4 تشخيصون اچي سگهن ٿيون. پهرين هڪ هٽايو.'); return }
    setDxFull('')
    void apply(v => ({ ...v, ...dxPatch(next) }))
  }

  function addTypedDx() {
    const d = dxTyped.trim()
    if (!d) return
    const next = toggleDx(cur.current!, d)
    if (!next) { setDxFull('Four is the most a slip carries. Take one off first. \u2014 پرچي تي وڌ ۾ وڌ 4 تشخيصون اچي سگهن ٿيون. پهرين هڪ هٽايو.'); return }
    if (hasDx(cur.current!, d)) { setDxTyped(''); return }   // already there, nothing to say
    setDxFull(''); setDxTyped('')
    void apply(v => ({ ...v, ...dxPatch(next) }))
  }

  const setLine = (i: number, patch: Partial<RxLine>) =>
    apply(v => ({ ...v, lines: v.lines.map((l, k) => (k === i ? { ...l, ...patch } : l)) }))

  function bump(i: number) {
    setFlash(i)
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    rows.current[i]?.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' })
    setTimeout(() => setFlash(null), 1800)
  }

  /** Already on the list? Show him the row he already has instead of adding a
   *  second one. No dialog — the flashing row says more than a warning would. */
  function addDrug(id: string, force = false) {
    const at = cur.current!.lines.findIndex(l => l.drugId === id)
    if (at >= 0 && !force) { bump(at); return }
    const d = drugs[id]
    apply(v => ({ ...v, lines: [...v.lines, { drugId: id, dose: { m: 1, d: 0, n: 1 },
      meal: 'after', days: d?.defaultDays ?? 5 }] }))
    setQ('')
  }

  async function addTyped(force = false) {
    const text = q.trim(); if (!text) return
    const norm = text.toLowerCase().replace(/\s+/g, ' ')
    // a typo must not become a permanent chip — check what he already has first
    const hit = all.find(d => `${d.brand} ${d.strength}`.toLowerCase().replace(/\s+/g, ' ') === norm
                           || d.brand.toLowerCase() === norm)
    if (hit) { addDrug(hit.id); return }
    const { name, rest } = splitBrand(text)

    // One medicine under four spellings starts here, so ask once — never block.
    // Confirming shows him exactly what will be printed on the paper.
    const near = similarDrugs(name.toUpperCase(), rest, all)
    if (near.length && !force) {
      setNearMiss({ text, near })
      return
    }
    const d: Drug = {
      id: 'own_' + uid(), brand: name.toUpperCase(), strength: rest, generic: '',
      sd: toSindhi(name), sdReviewed: false, pending: true, form: 'tab', unitSd: 'گوري',
      addedAt: Date.now(),
    }
    await db.drugs.add(d)
    setNearMiss(null)
    setAll(await doctorDrugs(formulary))
    setQ('')
    apply(v => ({ ...v, lines: [...v.lines, { drugId: d.id, dose: { m: 1, d: 0, n: 1 }, meal: 'after', days: 5 }] }))
  }

  /**
   * Copy the last prescription onto this visit, doses and days included.
   *
   * It appends rather than replaces, and skips anything already on the sheet,
   * because the doctor has usually already tapped one or two things before he
   * thinks of this. Medicines the doctor has since retired are dropped, and he
   * is told how many, rather than silently printing something withdrawn.
   */
  async function repeatLast() {
    if (!prev || locked) return
    const have = new Set(cur.current!.lines.map(l => l.drugId))
    const live = prev.lines.filter(l => drugs[l.drugId] && !have.has(l.drugId))
    const gone = prev.lines.length - live.length - prev.lines.filter(l => have.has(l.drugId)).length
    if (!live.length) { setRepeatMsg('Everything from last time is already here.'); return }
    // snap AND given are stripped: this is a fresh prescription, not a copy of
    // what the pharmacy handed over last month
    await apply(v => ({ ...v, lines: [...v.lines, ...live.map(l => ({ ...l, snap: undefined, given: undefined }))] }))
    setRepeatMsg(gone > 0
      ? `${live.length} brought back. ${gone} no longer on your list, so left out.`
      : `${live.length} brought back from last time. Check every dose before printing.`)
  }

  /** His own set, applied the same way a combination is: append, never remove. */
  function applySet(st: RxSet) {
    apply(v => {
      const have = new Set(v.lines.map(l => l.drugId))
      const add = st.lines.filter(l => drugs[l.drugId] && !have.has(l.drugId))
      return { ...v, lines: [...v.lines, ...add] }
    })
  }

  async function keepAsSet() {
    if (!naming.trim() || !cur.current!.lines.length) return
    await saveSet(naming, cur.current!.lines)
    setNaming('')
    setSets(await listSets())
  }

  /**
   * Take an entry out of the dictionary and make it his.
   *
   * A COPY, not a reference. From here it behaves like every other medicine on
   * his list, and a later dictionary update can never quietly rewrite something
   * he has already reviewed and prescribed.
   */
  async function takeFromDictionary(e: DictEntry) {
    const key = `${e.brand} ${e.strength}`.toLowerCase().replace(/[^a-z0-9]/g, '')
    const already = all.find(d => `${d.brand} ${d.strength}`.toLowerCase().replace(/[^a-z0-9]/g, '') === key)
    if (already) { setQ(''); addDrug(already.id); return }
    // One builder for both prescribing screens; the reasoning about sdReviewed
    // and the route lives on drugFromShelf in rx.ts now.
    const d: Drug = drugFromShelf(e, 'own_' + uid())
    await db.drugs.add(d)
    setAll(await doctorDrugs(formulary))
    setQ(''); setNearMiss(null)
    apply(v => ({ ...v, lines: [...v.lines, { drugId: d.id, dose: { m: 1, d: 0, n: 1 }, meal: 'after', days: 5 }] }))
  }

  const ready = linesReady(visit.lines, drugs)
  const badIdx = ready.bad
  /**
   * Which lines are the same molecule as some other line, computed once for the
   * whole prescription rather than once per row. The formula column is the only
   * thing that can see this: two brands of paracetamol share no letters.
   */
  const twins = sameMolecule(visit.lines.map(l => l.snap?.generic ?? drugs[l.drugId]?.generic))

  /**
   * A LINE WHOSE MEDICINE CANNOT BE NAMED MUST NOT REACH PAPER.
   *
   * Either it carries a printed snapshot with a name in it, or its drug is on
   * the list right now. Anything else prints a row with a dose and no medicine,
   * which is worse than not printing at all: the patient takes it to a chemist
   * who cannot serve it, and nobody in the clinic sees what went out.
   */
  const namelessIdx = ready.nameless

  /** Build exactly what printSlip will be given, so the warm-up and the real
   *  print agree on the layout key. */
  /**
   * `at` is the patient AS THE DATABASE HAS HIM, which after a flush is not
   * the same thing as `pt`. See print(): this parameter exists because the
   * care line writes to storage and this component's copy cannot see it.
   */
  function slipData(at?: Patient, v: Visit = cur.current!) {
    return slipDataFor(v, at ?? pt!, drugs)
  }

  /**
   * Freeze what is about to be printed onto the prescription itself.
   *
   * From this moment the slip no longer depends on the medicine list. Correct a
   * spelling, merge a duplicate or retire a medicine later and the paper in the
   * patient's hand still says exactly what it said, which is the only honest
   * answer to "what did you prescribe this patient in March".
   *
   * IT MUST COPY EVERY FIELD THE PRINTER READS, AND IT DID NOT.
   *
   * `route` and `mlPerDose` were missing from this list while `printed()`, the
   * fallback used for a line with no snap, supplied both. So the harness was
   * measuring the path nobody prints on. On the path everybody prints on, an
   * eye drop lost the fact that it goes in the eye and printed the plate and
   * pill picture that means "after food", and a syrup that comes with a 2.5 ml
   * measure was costed as if it came with a 5 ml one, so the chemist was told
   * to hand over the wrong bottle.
   *
   * A field this loop forgets is a field the patient never gets back, because
   * from here the medicine list is not consulted again. When a field is added
   * to RxSnap it belongs here the same day.
   */
  async function freeze(): Promise<boolean> {
    return apply(v => ({ ...v, lines: freezeLines(v.lines, drugs) }))
  }

  /**
   * THE BUTTON MUST ALWAYS COME BACK.
   *
   * There was no try/finally here. Anything thrown inside — a font that never
   * loaded, a drug row the fitter could not measure, a printer the driver had
   * given up on — left `busy` true for ever. The PRINT button then reads
   * "Printing…", stays disabled, and that patient cannot be printed again
   * without reloading the page, in the middle of a queue of a hundred.
   *
   * A failure has to end with the doctor able to press the button again, and
   * told plainly that nothing came out.
   */
  async function print() {
    if (busy) return                                   // double-tap on a slow printer
    if (badIdx >= 0) { bump(badIdx); return }
    if (namelessIdx >= 0) { bump(namelessIdx); return }
    // Anything typed into the care line and not yet written down goes down
    // now, before a single field is frozen: see flushCare.
    await flushCare()
    /* AND THEN READ THE PATIENT BACK, because flushCare wrote to the database
       and not to this function.
       `pt` was captured when this handler was created, and no await makes a
       closure see a setState that happened inside it. So the flush above put
       the allergy safely on the disk and the slip was still assembled from the
       copy that predates it: the band the flush exists to save was written
       down and left off the paper anyway, which is the identical outcome to
       having no flush at all. It also decides what is FROZEN onto the visit
       below, so a stale read here would be permanent. */
    const now = (await db.patients.get(cur.current!.patientId)) ?? pt
    if (now && now !== pt) setPt(now)
    const noDoctor = slipDoctorMissing(cur.current!)
    if (noDoctor) { setErr(noDoctor); return }
    const badVital = vitalsBlocker(cur.current!)
    if (badVital) { setErr(badVital); return }
    setBusy(true)
    try {
      // Nothing goes on paper that is not on the disk first. If the freeze was
      // refused, the patient would walk out holding a prescription this clinic
      // has no record of, and apply() has already put the reason on the screen.
      if (!(await freeze())) return
      /* THE PAPER IS BUILT FROM THE STAMP, NOT BESIDE IT.
         The slip used to be assembled from the live patient and doctor, and
         the stamp worked out afterwards from whatever they were by then. A
         print takes seconds, the desk can correct a name inside them, and the
         record then swore to a slip that never came out of the printer. So who
         it is for and whose name heads it are decided once, here, the paper is
         drawn from exactly those (the stamp laid over the visit, the same
         shape the phone's print uses), and the same stamp is what gets
         written. */
      const stamp = printedStamp(undefined, now ? whoFor(now) : undefined, docFor(cur.current!))
      await printSlip(slipData(now ?? undefined, { ...cur.current!, ...stamp }))
      // status and printedAt are written HERE and only here, as their own
      // targeted patch: they are not in MINE, so no other tap on this screen
      // can drag a stale copy of them over what the desk did meanwhile
      // and WHO it was printed for, frozen in the same breath as the medicines:
      // the desk may correct a spelling tomorrow, and this paper may not change
      const wrote = await db.visits.update(visitId, stamp)
      if (!wrote) {
        // The row went while the sheet was coming out. This is said under
        // "That did not save" and not as a printer fault, because the printer
        // did its part: there is a slip, and there is no record of it.
        setSaveErr('This visit was removed on another screen while the slip was printing. '
          + 'The slip in your hand is not on record. Take it back and add the patient to the queue again.')
        return
      }
      cur.current = { ...cur.current!, ...stamp }
      setVisit(cur.current)
      signal({ kind: 'printed', token: cur.current?.token ?? 0 })
      // The first print after an idle hour is the slow one. Remembering this
      // one is what lets the NEXT doctor's screen say "the printer has been
      // idle" instead of looking frozen for eight seconds in front of a room.
      notePrinted()
      setCold(false)
      setErr('')
    } catch (e) {
      console.error('[nuskho] print failed', e)
      setErr('Check the printer is on, has paper, and is not showing an error, then press PRINT again.')
    } finally {
      setBusy(false)
    }
  }

  async function reprint() {
    if (busy) return
    setBusy(true)
    try {
      await printSlip(slipData())
      setErr('')
    } catch (e) {
      console.error('[nuskho] reprint failed', e)
      setErr('Check the printer is on and has paper, then press it again.')
    } finally {
      setBusy(false)
    }
  }

  /** Amending makes a NEW prescription. The paper already in the patient's hand
   *  must never quietly stop matching what the record says. */
  async function amend() {
    const id = uid()
    const v = cur.current!
    // The fee and the token belong to the ORIGINAL visit. Copying them made the
    // clinic show two rows with the same number, and made the evening's cash
    // total count the same rupees twice, every time a slip was corrected.
    // testsPaidAt is stripped too: the in-room tests were done once and paid
    // once against the ORIGINAL; the copy carries the readings so they print,
    // and daySummary skips amendments when it adds up test money.
    // The printed patient, the printed heading and the referral stay behind as
    // well. What is left out, and why each, is in amendCopy (rx.ts), which a
    // test holds to it.
    // The token is the room's own numbering: an amended slip in Room 2 is a
    // Room 2 token.
    await db.visits.add(amendCopy(v, id, await nextToken(v.doctorId), Date.now()))
    onDone()
    location.hash = ''
    setTimeout(() => window.dispatchEvent(new CustomEvent('nuskho:open', { detail: id })), 0)
  }

  return (
    <div className="pane">
      <button className="btn ghost" onClick={onBack} style={{ marginBottom: 12 }}>← Queue</button>
      {/* THE PATIENT, AS A CARD. The token is the number the room is called
          by, so it is the one thing on this banner set large enough to read
          from the door. */}
      <div className="who ptcard">
        <span className="tk-badge" aria-label={`Token ${visit.token}`}>{visit.token}</span>
        <span className="pt-main">{pt.name}
          <span>No. {patientCode(pt.num)}{pt.age ? ` · ${pt.age}` : ''}{pt.sex ? ` · ${pt.sex}` : ''}
            {multiRoom() && doctorById(visit.doctorId) &&
              <> · Room {doctorById(visit.doctorId)!.room} · {doctorById(visit.doctorId)!.nameEn}</>}
          </span>
        </span>
        <IcUser size={22} className="pt-ic" />
      </div>

      {/* THE SAME CORRECTION THE DESK HAS, because the doctor is frequently
          the desk: plenty of evenings there is nobody else at the door, and
          the age is the field he is most likely to catch. Correcting after a
          print is allowed and safe — the printed slip carries its own copy of
          the name (WhoSnap) and cannot be altered by anything typed here. */}
      {can('money') && (
        fixOpen ? (
          <FixPatient pt={pt} printed={fixPrinted} by={ROLE_NAME[role()]}
                      onClose={() => setFixOpen(false)}
                      onSave={async patch => {
                        const why = await correctPatient(pt.id, patch, ROLE_NAME[role()])
                        if (why) return why
                        const fresh = await db.patients.get(pt.id)
                        if (fresh) setPt(fresh)
                        // the preview reads the patient and its effect watches
                        // the visit, so nudge it, exactly as saveAlert does
                        cur.current = { ...cur.current! }
                        setVisit(cur.current)
                        return null
                      }} />
        ) : (
          <button className="lnk" onClick={async () => {
            const his = await db.visits.where('patientId').equals(pt.id).toArray()
            setFixPrinted(printedCount(his))
            setFixOpen(true)
          }}>correct these details · تفصيل درست ڪريو</button>
        )
      )}

      {/* Directly under the name, above everything he is about to write. */}
      <CareLine key={pt.id} alert={pt.alert} pregnant={visit.pregnant} sex={pt.sex}
                disabled={locked || busy}
                onAlert={saveAlert} onPregnant={savePregnant} />

      {/* Above everything, and not down by the PRINT button, because it is true
          of the whole screen: what he is looking at came back from the disk and
          the tap he just made is not in it. */}
      {saveErr && (
        <div className="saidno">
          <Note tone="stop" title="That did not save">{saveErr}</Note>
        </div>
      )}

      {/* THE OTHER DOCTOR'S RECORD, AND IT STAYS HIS.
          Everything in this card is read from the sending consultation live and
          rendered as text. There is no control in it, nothing here writes, and
          the prescription this doctor is about to build below is empty and his
          own. See refer.ts for why it is a card and not an inbox. */}
      {inc && (
        <div className="fromdoc">
          <div className="fd-h">
            <b>Sent to you by {inc.doctorEn}{inc.room ? ` · Room ${inc.room}` : ''}</b>
            <span>{new Date(inc.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
          </div>
          <p className="fd-why">{inc.note}</p>
          <div className="fd-body">
            {dxText(inc.from) && <div><b>He found</b> {dxText(inc.from)}</div>}
            {filled(inc.from.vitals).length > 0 && (
              <div><b>He recorded</b> {filled(inc.from.vitals)
                .map(([d, val]) => `${d.short} ${val}${d.unit ? ' ' + d.unit : ''}`).join(' · ')}</div>
            )}
            <div><b>He prescribed</b> {inc.from.lines.length
              ? inc.from.lines.map(l => `${l.snap?.brand ?? drugs[l.drugId]?.brand ?? '?'} ${l.snap?.strength ?? ''}`.trim()).join(', ')
              : 'nothing — he sent him straight on'}</div>
          </div>
          <small>You are reading {inc.doctorEn}'s consultation, not writing in it. Your prescription
            below is your own and prints under your name.</small>
        </div>
      )}

      {/* The returning patient is a large share of an OPD evening, and re-entering
          the same prescription by hand is where transcription errors breed. This
          brings the last one back to be edited, never to be printed unread: the
          doses and days come with it and every one is still tappable. */}
      {prev && (
        <div className="prev">
          {/* WHOSE last visit. In a building with several rooms this strip has
              always shown the patient's previous prescription whatever room
              wrote it, which is right — a doctor treating a man tonight must
              know what he was given last month, and hiding it is how two
              courses of the same antibiotic get prescribed. But it said
              nothing about who wrote it, so a doctor read a colleague's line
              as his own. It names him now. */}
          {multiRoom() && doctorById(visitDoctorId(prev.doctorId))?.id !== visitDoctorId(visit.doctorId)
            ? `${doctorById(visitDoctorId(prev.doctorId))?.nameEn ?? 'Another room'}, ` : ''}
          Last visit {Math.round((Date.now() - prev.createdAt) / 86400000)} days ago
          {dxText(prev) ? `, ${dxText(prev)}` : ''}. {prev.lines.map(l => (l.snap?.brand ?? drugs[l.drugId]?.brand ?? '?')).join(', ')}
          {!locked && prev.lines.length > 0 && (
            <button className="lnk" onClick={repeatLast}>bring it back to edit</button>
          )}
        </div>
      )}

      {locked && (
        <div className="lockbar">
          Printed at {new Date(visit.printedAt!).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.
          The patient has this paper, so it cannot be edited.
          <div className="row" style={{ marginTop: 10 }}>
            <button className="btn ghost" onClick={reprint} disabled={busy}>Reprint same slip</button>
            <button className="btn" onClick={amend}>Amend on a new slip</button>
          </div>
        </div>
      )}
      {repeatMsg && <div className="note">{repeatMsg}</div>}

      {/* The money was already taken at the door. All the doctor does here is
          decide that this one pays less, or nothing, and send him back to the
          counter for it. */}
      {/* A clinic that stops charging still owes back whatever it owes back.
          The setting hides the fee for tokens that never had one; a token that
          HAS money on it keeps its line, or a refund granted last week becomes
          invisible to the only screen that can hand it over. */}
      {(chargesFee() || !!visit.fee) && <FeeBar visit={visit} onChange={reload} />}

      {/* Disabled while a print is in flight as well. The lines are frozen
          and the paper drawn before the visit is stamped, so a dose tapped in
          between changed the record after the sheet had been rendered. The
          PRINT button and its messages sit outside this fieldset. */}
      <fieldset disabled={locked || busy} style={{ border: 0, padding: 0, margin: 0, opacity: locked ? .55 : 1 }}>
        {/* Vitals the compounder already took, and anything the doctor runs on a
            strip machine while the patient is sitting there. Both print. */}
        <Vitals which="vital" value={visit.vitals ?? {}} age={pt.age}
                onChange={saveVitals} startOpen
                title="Checked before you saw them" />
        <Vitals which="test" value={visit.vitals ?? {}} age={pt.age}
                onChange={saveVitals} startOpen />

        {/* THE DESK. On a wide screen the prescription grows on the left while
            the picking surface stays put on the right, so adding the fourth
            medicine does not mean scrolling past the first three. On a phone
            the two stack and the flow is what it always was. */}
        <div className="composegrid">
        <div className="cg-left">
        {/* SEVERAL, because a consultation here ends with several. The chips
            are a multi-select now; the box under them takes one he did not
            put on his list in Setup, because a doctor who has just found
            "threatened miscarriage" should not have to leave the room to be
            able to write it down. Capped at MAX_DX, and the cap says so
            rather than swallowing the fifth tap. */}
        <h2><IcBook size={17} /> {picked.length > 1 ? 'Diagnoses' : 'Diagnosis'}
          <i className="sd">{picked.length > 1 ? 'تشخيصون' : 'تشخيص'}</i>
          {picked.length > 0 && <span className="hcount">{picked.length}</span>}</h2>
        <div className="chips">
          {myDx.map(d => (
            <button key={d} className={`chip ${hasDx(visit, d) ? 'on' : ''}`}
                    onClick={() => pickDx(d)}>{d}
              {/* THE CHIP SHOWS WHAT THE SLIP WILL SHOW, and only once it is
                  picked. A reviewed diagnosis carries its Sindhi here exactly
                  as it will carry it on paper; an unreviewed one carries
                  none, here and there. Unpicked chips stay bare, because
                  twenty chips each wearing a second script is a wall. */}
              {hasDx(visit, d) && dxSd(d) && <i className="sd">{dxSd(d)}</i>}
            </button>
          ))}
        </div>
        {/* One he typed that is not on his list. It shows as a chip like any
            other so it can be taken off the same way. */}
        {picked.filter(d => !myDx.includes(d)).length > 0 && (
          <div className="chips" style={{ marginTop: 6 }}>
            {picked.filter(d => !myDx.includes(d)).map(d => (
              <button key={d} className="chip on" onClick={() => pickDx(d)}>{d}
                {dxSd(d) && <i className="sd">{dxSd(d)}</i>}
              </button>
            ))}
          </div>
        )}
        <div className="saveset dxadd">
          <input value={dxTyped} maxLength={60} placeholder="something else he found — ڪا ٻي تشخيص"
                 onChange={e => { setDxTyped(e.target.value); setDxFull('') }}
                 onKeyDown={e => { if (e.key === 'Enter') addTypedDx() }} />
          <button className="btn ghost" disabled={!dxTyped.trim()} onClick={addTypedDx}>Add</button>
        </div>
        {dxFull && <p className="hint" style={{ color: 'var(--warn)' }}>{dxFull}</p>}
        {/* SAID, RATHER THAN LEFT TO BE DISCOVERED AT THE PRINTER.
            Most diagnoses have no reviewed Sindhi yet, and the family reading
            the slip is exactly who the Sindhi is for. This is not a warning —
            English on the slip is correct and always has been — it is the
            same honesty the medicine list gives about an unticked name, so
            the doctor knows what the paper will look like before it exists. */}
        {picked.some(d => !dxSd(d)) && (
          <p className="hint">
            {picked.filter(d => !dxSd(d)).join(', ')}{' '}
            {picked.filter(d => !dxSd(d)).length === 1 ? 'prints' : 'print'} in English only.
            The Sindhi for {picked.filter(d => !dxSd(d)).length === 1 ? 'it' : 'those'} has
            not been reviewed yet.
            <i className="sd"> صرف انگريزيءَ ۾ ڇپبي. ان جي سنڌي اڃا چڪاسيل ناهي.</i>
          </p>
        )}

        <h2><IcPill size={17} /> Medicines, printed in this order</h2>
        {/* A REMINDER, AND DELIBERATELY NOT A RULE. Nothing in this app knows a
            child's dose, and it is not going to pretend to: it says who is in
            the chair and leaves the arithmetic to the person qualified to do
            it. See clinical-decisions-needed.md. */}
        {isChild(pt.age) && (
          <p className="hint" style={{ marginTop: -6 }}>
            {pt.name} is {pt.age}. Nuskho does not check doses by age or weight.
          </p>
        )}
        {visit.lines.map((l, i) => {
          /* A LINE WHOSE MEDICINE LEFT THE LIST MUST STILL BE ON THE SCREEN.
             This used to return null for it, so a medicine archived or merged
             in Setup vanished from the doctor's view while linesReady still
             passed it on its snapshot and the printer still printed it: a row
             the patient receives and the doctor cannot see, edit or remove.
             The frozen snapshot carries everything the card needs, so the card
             is drawn from it and says why. A line with neither medicine nor
             snapshot is shown as the nameless thing it is, with its × button. */
          const live = drugs[l.drugId]
          const d = live ?? (l.snap?.brand
            ? { id: l.drugId, addedAt: 0, ...l.snap } as Drug
            : undefined)
          if (!d) return (
            <div className="line bad" key={i} ref={el => { rows.current[i] = el }}>
              <div className="hd">
                <div><b><span className="ln">{i + 1}</span>Medicine not found</b>
                  <small>This line has no medicine name. Remove it and add the medicine again.</small></div>
                <button className="x" onClick={() => apply(v => ({ ...v, lines: v.lines.filter((_, k) => k !== i) }))}>×</button>
              </div>
            </div>
          )
          const empty = isEmpty(l)
          return (
            <div className={`line ${flash === i ? 'flash' : ''} ${empty ? 'bad' : ''}`} key={i}
                 ref={el => { rows.current[i] = el }}>
              <div className="hd">
                <div><b><span className="ln">{i + 1}</span><FormIcon form={l.snap?.form ?? d.form} route={l.snap?.route ?? d.route} className="fi" />{d.brand} {d.strength}</b>
                  {/* THE WHO LABEL THAT USED TO SIT HERE IS GONE.
                      It printed "WHO Watch" beside the stronger antibiotics,
                      taken from the AWaRe list, and it was a true published
                      fact. It was also the only thing on this screen that was
                      about WHO rather than about the patient in the chair, and
                      a doctor in Larkana does not choose between two
                      antibiotics because a body in Geneva put one of them in a
                      different column. The warning that earns its place is the
                      one right below, which says he has written the same
                      molecule twice tonight, and that is his own prescription
                      talking back to him. */}
                  <small>{d.generic || (d.pending ? 'typed in, tidy this up tonight' : '')}
                    {!live && <> · no longer on your list; prints as frozen</>}</small></div>
                <button className="x" onClick={() => apply(v => ({ ...v, lines: v.lines.filter((_, k) => k !== i) }))}>×</button>
              </div>
              {/* FOUR SLOTS, IN THE ORDER OF THE DAY.
                  The evening is here for everyone, because a control the
                  doctor has to find is a control he does not use, and QID is
                  most of what an eye drop or an antibiotic needs. It costs
                  nothing on screen: the row already wraps. On PAPER it is only
                  printed when a line actually uses it, because there the width
                  is real and measured. */}
              <div className="dosegrid">
                {!l.sos && <>
                {TIMES.map(k => (
                  <button key={k} className={`dbtn ${l.dose[k] ? 'on' : ''}`}
                          onClick={() => setLine(i, { dose: { ...l.dose, [k]: cycle(l.dose[k] ?? 0) } })}>
                    {l.dose[k] === 0.5 ? '½' : l.dose[k] || '—'}
                    <small>{timeEnFor(k).toUpperCase()}</small>
                  </button>
                ))}
                {/* WHICH EYE, AND ONLY WHERE THERE ARE TWO OF THEM.
                    The slip could say one thing for an eye drop and it was "in
                    BOTH eyes", so a doctor treating one red eye printed a paper
                    telling the patient to medicate the healthy one as well. It
                    cycles rather than opening a picker, because it sits in a
                    row of controls the doctor taps without looking down, and it
                    starts on BOTH, which is what the app used to assume and is
                    still the commoner answer. */}
                {sideMatters(drugs[l.drugId]?.route ?? l.snap?.route) ? (
                  <button className="dbtn on" style={{ minWidth: 78 }}
                          onClick={() => setLine(i, { side: l.side === undefined ? 'R' : l.side === 'R' ? 'L' : undefined })}>
                    {l.side === 'R' ? 'right' : l.side === 'L' ? 'left' : 'both'}
                    <small>{(drugs[l.drugId]?.route ?? l.snap?.route) === 'ear' ? 'EAR' : 'EYE'}</small>
                  </button>
                ) : (
                  <button className="dbtn on" style={{ minWidth: 96 }}
                          onClick={() => setLine(i, { meal: l.meal === 'after' ? 'before' : l.meal === 'before' ? 'any' : 'after' })}>
                    {l.meal === 'after' ? 'after' : l.meal === 'before' ? 'before' : '—'}<small>FOOD</small>
                  </button>
                )}
                <div className="stp">
                  <button onClick={() => setLine(i, { days: Math.max(1, l.days - 1) })}>−</button>
                  <div className="v">{l.days} d</div>
                  <button onClick={() => setLine(i, { days: Math.min(30, l.days + 1) })}>+</button>
                </div>
                </>}
                {l.sos && (
                  <div className="stp">
                    <button onClick={() => setLine(i, { supply: Math.max(0, (l.supply ?? 0) - 1) })}>−</button>
                    <div className="v">{l.supply ?? 0} give</div>
                    <button onClick={() => setLine(i, { supply: Math.min(200, (l.supply ?? 0) + 1) })}>+</button>
                  </div>
                )}
                <button className={`dbtn sosb ${l.sos ? 'on' : ''}`}
                        onClick={() => setLine(i, l.sos
                          ? { sos: false, sosReason: undefined, supply: undefined, sosMax: undefined }
                          : { sos: true, dose: { m: 0, d: 0, n: 0 }, supply: l.supply ?? 10 })}>
                  SOS<small>{l.sos ? 'SCHEDULE' : 'WHEN NEEDED'}</small>
                </button>
              </div>
              {l.sos && (
                <div className="chips sosrow">
                  {sosReasons.map(r => (
                    <button key={r.key} className={`chip ${l.sosReason?.en === r.en ? 'on' : ''}`}
                            onClick={() => setLine(i, { sosReason: { en: r.en, sd: r.sd } })}>
                      {r.en.replace(/^for /, '')}
                    </button>
                  ))}
                  <label className="sosmaxin">max/day&nbsp;
                    <input inputMode="numeric" maxLength={2} value={l.sosMax ?? ''}
                           onChange={e => setLine(i, { sosMax: +e.target.value.replace(/\D/g, '') || undefined })} />
                  </label>
                </div>
              )}
              {/* his own line under the medicine; prints as typed, under the generic */}
              <div className="fld linenote">
                <input value={l.note ?? ''} maxLength={160} placeholder="a note under this medicine, optional (prints)"
                       onChange={e => setLine(i, { note: e.target.value || undefined })} />
              </div>
              {empty && <div className="badmsg">{l.sos
                ? (!l.sosReason?.en ? 'Pick what it is for. This would print with no reason.' : 'Nothing to hand over: set how many to give.')
                : 'No dose set. This would print with no instruction.'}</div>}
              {/* THE SAME MOLECULE UNDER TWO BRANDS.
                  The duplicate check above this one matches on the medicine's
                  id, so it catches PANADOL written twice and cannot catch
                  PANADOL plus CALPOL, which are the same paracetamol. A patient
                  handed both takes a double dose of the commonest drug in
                  Pakistan. It warns and does not refuse: a tablet by day and a
                  syrup a child will swallow at night is a real prescription. */}
              {twins.get(i) && (
                <div className="badmsg warn">
                  Same medicine as line {twins.get(i)!.map(k => k + 1).join(' and ')}:
                  {' '}both are {drugs[l.drugId]?.generic}. Check the total dose is what you mean.
                </div>
              )}
              {/* Arithmetic, not advice: what the buttons he just pressed add
                  up to. See courseCheck. */}
              {courseCheck(l, l.snap ?? snapFor(d)) && (
                <div className="badmsg warn">{courseCheck(l, l.snap ?? snapFor(d))}</div>
              )}
              {flash === i && <div className="badmsg ok">Already on this prescription.
                <button className="lnk" onClick={() => addDrug(l.drugId, true)}>Add a second line anyway</button></div>}
            </div>
          )
        })}

        </div>

        <div className="cg-right">
        {/* Only his own. Nothing we wrote fills a prescription — see formulary.ts. */}
        {sets.length > 0 && (<>
          <h2>Your own sets, one tap</h2>
          <div className="chips">
            {sets.map(st => (
              <button key={st.id} className="chip mine" onClick={() => applySet(st)}
                      title="A set you saved yourself">{st.name}</button>
            ))}
          </div>
        </>)}

        <div className="fld">
          <input value={q} onChange={e => { setQ(e.target.value); setNearMiss(null) }}
                 placeholder="Type two letters to find a medicine…"
                 onKeyDown={e => { if (e.key === 'Enter' && grid.length === 0) addTyped() }} />
        </div>

        {/* Asked once, never enforced. One tap on an existing medicine is the
            only thing that stops the same drug living under four spellings. */}
        {nearMiss && (
          <div className="nearmiss">
            <b>You already have something like “{nearMiss.text}”.</b>
            <div className="chips">
              {nearMiss.near.map(d => (
                <button key={d.id} className="chip on"
                        onClick={() => { setNearMiss(null); setQ(''); addDrug(d.id) }}>
                  Use {d.brand}{d.strength ? ' ' + d.strength : ''}
                </button>
              ))}
            </div>
            <button className="lnk" onClick={() => addTyped(true)}>
              No, add “{nearMiss.text}” as a new medicine
            </button>
          </div>
        )}
        <div className="chips">
          {grid.slice(0, 24).map(d => {
            const on = visit.lines.some(l => l.drugId === d.id)
            return <button key={d.id} className={`chip ${on ? 'have' : ''}`} onClick={() => addDrug(d.id)}>
              <FormIcon form={d.form} route={d.route} size={16} className="fi" />
              {on ? '✓' : '+'} {d.brand}{d.strength ? ' ' + d.strength : ''}</button>
          })}
        </div>

        {/* AN EMPTY SHELF USED TO BE AN EMPTY SCREEN.
            Our eleven sample medicines are shown until setup is finished and
            then they go, which is right: they are ours, not his, and leaving
            them in means "AUGMENTIN 625 mg" and his own "AUGMENTIN 625mg" both
            sitting in the picker as separate medicines. But nothing said so.
            A doctor who finished setup on Tuesday opened his first patient on
            Wednesday, saw white space where the medicines had been, and had no
            reason to think the box above him now reaches 249 Pakistani brands.
            One sentence, only on the evening it is true. */}
        {!q.trim() && ordered.length === 0 && (
          <p className="hint" style={{ marginTop: 2 }}>
            Nothing on your own list yet. Type two letters above to find a medicine:
            the common Pakistani brands are there, and the first one you tap becomes yours.
          </p>
        )}

        {/* Type-to-find, and the only place the dictionary appears. Every row
            shows brand, strength, form and generic, because that is what
            actually separates two medicines whose names look alike. A picture
            would raise his confidence without raising his accuracy. */}
        {q.trim().length >= 2 && (() => {
          const have = new Set(all.map(d => `${d.brand} ${d.strength}`.toLowerCase().replace(/[^a-z0-9]/g, '')))
          const found = searchDictionary(q).filter(
            e => !have.has(`${e.brand} ${e.strength}`.toLowerCase().replace(/[^a-z0-9]/g, '')))
          return (
            <div className="dict">
              {found.length > 0 && <div className="dhead">Not on your list yet</div>}
              {found.map(e => (
                <button className="drow2" key={e.brand + e.strength} onClick={() => takeFromDictionary(e)}>
                  <span className="dl">{dictLine(e)}</span>
                  {e.sd && <span className="sd">{e.sd}</span>}
                  <span className="add">add</span>
                </button>
              ))}
              <button className="drow2 own" onClick={() => addTyped()}>
                <span className="dl">Add “{q.trim()}” in your own words</span>
                <span className="add">add</span>
              </button>
            </div>
          )
        })()}

        {/* Saved only because he typed a name for it. Nothing here is inferred
            from a pattern, and no set is ever offered because of a diagnosis or
            a patient: the moment the app proposes a medicine he did not choose,
            it stops being a typewriter. */}
        {visit.lines.length > 1 && (
          <div className="saveset">
            <input value={naming} placeholder="save these as a set, e.g. my chest infection"
                   onChange={e => setNaming(e.target.value)}
                   onKeyDown={e => { if (e.key === 'Enter') keepAsSet() }} />
            <button className="btn ghost" disabled={!naming.trim()} onClick={keepAsSet}>Save the set</button>
          </div>
        )}
        {sets.length > 0 && (
          <p className="hint">
            Your sets: {sets.map(st => (
              <span key={st.id} className="setrow">{st.name}
                <button className="lnk" onClick={async () => { await deleteSet(st.id); setSets(await listSets()) }}>remove</button>
              </span>
            ))}
          </p>
        )}

        {/* The paper itself, while it is being written. Laptop only. */}
        {visit.lines.length > 0 && (
          <SlipPreview data={slipData} />
        )}

        </div>
        </div>

        <h2>Lab tests</h2>
        <div className="chips">
          {labTests.map(t => {
            const key = `${t.en}|${t.sd}`; const on = visit.tests.includes(key)
            return <button key={t.en} className={`chip ${on ? 'on' : ''}`}
                     onClick={() => apply(v => ({ ...v, tests: on ? v.tests.filter(x => x !== key) : [...v.tests, key] }))}>
              {t.en}</button>
          })}
        </div>

        <h2>Advice</h2>
        <div className="chips">
          {adviceList.map(a => {
            const key = `${a.sd}|${a.en}|${a.icon}`; const on = visit.advice.includes(key)
            return <button key={a.en} className={`chip ${on ? 'on' : ''}`}
                     onClick={() => apply(v => ({ ...v, advice: on ? v.advice.filter(x => x !== key) : [...v.advice, key] }))}>
              {a.en}</button>
          })}
        </div>

        {/* COME BACK WHEN.
            `nextVisit` has printed on the slip since the first sheet, under a
            Sindhi heading, and NOTHING on any screen could set it. So the line
            existed on paper and was always blank, which is the same as
            promising a patient something and then not saying it.

            Chips, not a date picker. "In five days" is what a doctor says out
            loud and it is what a patient repeats to his family. A calendar date
            is a thing to be misread, and this clinic runs on two calendars. */}
        <h2>Come back</h2>
        <div className="chips">
          {NEXT_VISIT.map(w => {
            const on = visit.nextVisit === w
            return <button key={w} className={`chip ${on ? 'on' : ''}`}
                     onClick={() => apply(v => ({ ...v, nextVisit: on ? undefined : w }))}>{w}</button>
          })}
        </div>
        <input className="nextvin" value={visit.nextVisit ?? ''} placeholder="or type it, printed as you type it"
               maxLength={44}
               onChange={e => apply(v => ({ ...v, nextVisit: e.target.value || undefined }))} />
      </fieldset>

      {/* OUTSIDE the fieldset, so it works after the slip has printed too.
          A doctor prints the prescription and then says "and go and see Dr
          Soomro" constantly. Locking that behind Amend would mean the app can
          only record referrals decided in the right order. */}
      <SendOnBar visit={visit} locked={locked} onChange={reload} />

      {!locked && (<>
        <Bell />

        <div className="sticky">
          {err && <Note tone="stop" title="Nothing was printed">{err}</Note>}
          {/* THE FIRST PRINT OF THE EVENING IS THE SLOW ONE.
              A laser that has been idle an hour takes several seconds to wake,
              and it does that at nine in the evening in front of a full room,
              with no sign that anything is happening. Knowing it is coming is
              most of the fix: a doctor who was told expects it, and a doctor
              who was not presses PRINT again and gets two slips. */}
          {/* A slip with no diagnosis is legal and sometimes right; it must
              not be an accident. Said once, above the button, not blocking. */}
          {picked.length === 0 && visit.lines.length > 0 && !busy && (
            <p className="hint" style={{ marginTop: 0 }}>
              No diagnosis picked. The slip prints without one.
            </p>
          )}
          {cold && !busy && (
            <p className="hint" style={{ marginTop: 0 }}>
              The printer has not been used for a while. The first sheet may take a few
              seconds to wake it. Press once.
            </p>
          )}
          {tooLong && (
            <p className="hint warnhint">
              This prescription is longer than the paper. The bottom of the last sheet
              will not print — usually the tests and the advice. Shorten them, or take a
              medicine off, and it fits.
            </p>
          )}
          <button className={`btn wide ${badIdx >= 0 || namelessIdx >= 0 ? 'warn' : ''}`} onClick={print}
                  disabled={busy || visit.lines.length === 0}>
            {!busy && badIdx < 0 && namelessIdx < 0 && <IcPrint size={20} />}
            {busy && <span className="sheetout" aria-hidden><i /></span>}
            {/* The "it went" tick is NOT here. It was, for an hour, and it could
                never be seen: this screen closes about sixteen milliseconds
                after the print, so the state existed for one frame and then
                unmounted. The feedback lives on the toast instead, which is
                raised in the same breath and outlives this screen. */}
            {busy ? 'Printing…'
              : namelessIdx >= 0 ? `Line ${namelessIdx + 1} has no medicine name. Remove it and add it again`
              : badIdx >= 0 ? `${drugs[visit.lines[badIdx].drugId]?.brand} has no dose. Tap to fix`
              : `PRINT for ${pt.name}  (${visit.lines.length})`}
          </button>
        </div>
      </>)}
      <p className="hint">The paper pad stays on the desk. If anything fails, the doctor handwrites that one patient and we continue.</p>

      {tour && <Tour role={role()} screen="compose" onClose={() => setTour(false)} />}
    </div>
  )
}

/* -------------------------------------------------------------- sent on */

/**
 * SENDING A PATIENT ON.
 *
 * One control for both of the things a doctor means by it: down the corridor to
 * another room in this building, or out of it to a hospital or a specialist in
 * another city. They feel like one act to him, so they are one control.
 *
 * IT IS CLOSED UNTIL HE OPENS IT. Most consultations do not end in a referral,
 * and a permanently expanded block of destination pickers below the medicines
 * would be one more thing to scroll past two hundred times an evening.
 *
 * THE REASON IS REQUIRED. Not out of tidiness: it is the entire content of the
 * referral. "Room 4" tells the next doctor nothing he cannot see from the
 * patient's face. Every referral protocol worth the name is a sentence about
 * why, and a referral with no why is why specialists complain about referrals.
 */
function SendOnBar({ visit, locked, onChange }: {
  visit: Visit; locked: boolean; onChange: () => Promise<void>
}) {
  const rooms = sendTargets()
  const [open, setOpen] = useState(false)
  const [to, setTo] = useState(rooms[0]?.id ?? '')
  const [place, setPlace] = useState('')
  const [note, setNote] = useState('')
  const [charge, setCharge] = useState(true)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const s = visit.sentOn
  const target = rooms.find(d => d.id === to)

  /**
   * `sendOn` answers {ok, why} for everything it can foresee, and the code
   * below reads it. What it did not do is come back at all when the write under
   * it refused: no catch, and `setBusy(false)` on the line after the await, so
   * the Send button read "Sending…" and stayed dead until the page was
   * reloaded. The patient is standing there being sent to another room.
   */
  async function go() {
    if (busy) return
    setBusy(true)
    try {
      const r = await sendOn(visit.id, {
        toDoctorId: to || undefined, toPlace: to ? undefined : place, note, charge,
      })
      if (!r.ok) { setErr(r.why); return }
      setErr(''); setOpen(false); setNote(''); setPlace('')
      await onChange()
    } catch (e) {
      console.error('[nuskho] send on failed', e)
      setErr(whyItFailed(e, 'He was not sent on'))
    } finally {
      setBusy(false)
    }
  }

  if (s) {
    const where = destinationEn(s)
    return (
      <div className="senton done">
        <div>
          <b>Sent on to {where}</b>
          <span>{s.note}</span>
          {/* Said plainly, because it is the difference between the other
              doctor reading this and not reading it. */}
          <small>{s.toVisitId
            ? locked
              ? 'That room has the token. It is NOT on the paper he is holding — press Reprint above if he should carry it too.'
              : 'That room has the token, and it prints on his slip.'
            : locked
              ? 'Recorded. It is NOT on the paper he is holding — press Reprint above if he should carry it.'
              : 'It prints on his slip.'}</small>
        </div>
        <button className="lnk" onClick={async () => {
          const r = await unsend(visit.id)
          if (!r.ok) { setErr(r.why); return }
          setErr(''); await onChange()
        }}>undo</button>
        {err && <p className="hint" style={{ color: '#8a5b00', width: '100%' }}>{err}</p>}
      </div>
    )
  }

  if (!open) {
    return (
      <div className="senton">
        <button className="lnk" onClick={() => setOpen(true)}>
          Send this patient on to another doctor
        </button>
      </div>
    )
  }

  return (
    <div className="senton open">
      <h2 style={{ marginTop: 0 }}>Send this patient on</h2>
      <div className="chips">
        {rooms.map(d => (
          <button key={d.id} className={'chip' + (to === d.id ? ' on' : '')}
                  onClick={() => setTo(d.id)}>Room {d.room} · {d.nameEn}</button>
        ))}
        <button className={'chip' + (to === '' ? ' on' : '')} onClick={() => setTo('')}>
          Somewhere else
        </button>
      </div>

      {to === '' && (
        <div className="fld"><label>Where</label>
          <input value={place} maxLength={80} placeholder="CMC Hospital, Larkana"
                 onChange={e => setPlace(e.target.value)} /></div>
      )}

      <div className="fld"><label>Why — the other doctor sees this, and it prints</label>
        <input value={note} maxLength={240} autoFocus
               placeholder="chest pain, ECG changes, please see today"
               onChange={e => { setNote(e.target.value); setErr('') }}
               onKeyDown={e => { if (e.key === 'Enter') go() }} /></div>

      {target && (
        <div className="chips">
          <button className={'chip' + (charge ? ' on' : '')} onClick={() => setCharge(true)}
                  disabled={target.fee <= 0}>
            He pays Room {target.room}'s fee, Rs {target.fee}
          </button>
          <button className={'chip' + (!charge ? ' on' : '')} onClick={() => setCharge(false)}>
            No second fee
          </button>
        </div>
      )}

      {err && <p className="hint" style={{ color: '#8a5b00' }}>{err}</p>}
      <div className="row">
        <button className="btn" onClick={go} disabled={busy || !note.trim()}>
          {target ? `Send to Room ${target.room}` : 'Record it'}
        </button>
        <button className="btn ghost" onClick={() => { setOpen(false); setErr('') }}>Cancel</button>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------- fee */

/**
 * The counter already took the money before this patient sat down. The only
 * decision left in the room is whether some of it goes back, which happens
 * often here, and is the one thing a doctor does not want to have to argue
 * about at the desk afterwards.
 */
function FeeBar({ visit, onChange }: { visit: Visit; onChange: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [amt, setAmt] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const f = visit.fee

  if (!f) {
    return <div className="feebar plain">No fee was recorded at the counter for this token.</div>
  }

  /**
   * MONEY, SO IT MAY NOT BE QUIET ABOUT FAILING.
   *
   * This wrote the discount and then told the counter to hand cash back, with
   * no guard of any kind. Two ways it went wrong. Pressed twice on a slow disk
   * it sent two refund messages for one discount, and the compounder, who sees
   * a message and not a ledger, hands the money over twice. And if the write
   * refused, the box closed, the doctor believed he had given the discount, and
   * the patient paid the full fee at a desk that had heard nothing.
   *
   * The bell only rings after the record says the discount is real, because the
   * message is a nudge toward something written down, never the thing itself.
   */
  async function give(newAmount: number) {
    if (busy) return
    setBusy(true)
    try {
      await grantDiscount(visit.id, newAmount, note)
      // The patient is about to walk the few steps back to the desk. Tell the
      // desk now rather than letting the compounder discover it when he looks.
      const back = (visit.fee?.amount ?? 0) - newAmount
      if (back > 0) {
        const pt = await db.patients.get(visit.patientId)
        signal({ kind: 'refund', token: visit.token, name: pt?.name ?? '', amount: back })
      }
      setErr(''); setOpen(false); setNote(''); setAmt('')
      await onChange()
    } catch (e) {
      console.error('[nuskho] the discount was not saved', e)
      setErr(whyItFailed(e, 'The discount was not saved, and the counter has not been told'))
    } finally {
      setBusy(false)
    }
  }

  if (f.refund) {
    return (
      <div className={'feebar ' + (f.refundedAt ? 'done' : 'back')}>
        <b>{f.refundedAt
          ? `Rs ${f.refund} was given back at the counter`
          : `Send him to the counter for Rs ${f.refund}`}</b>
        {!f.refundedAt && <button className="lnk" onClick={() => give(f.amount)} disabled={busy}>cancel that</button>}
        {err && <div className="saidno"><Note tone="stop" title="Nothing changed">{err}</Note></div>}
      </div>
    )
  }

  return (
    <div className="feebar">
      <label>Rs {f.amount} taken at the counter{f.state === 'due' ? ', not actually paid yet' : ''}</label>
      {err && <div className="saidno"><Note tone="stop" title="Nothing changed">{err}</Note></div>}
      {!open ? (
        <div className="row">
          <button className="btn ghost" onClick={() => setOpen(true)} disabled={!f.amount || busy}>
            Charge him less
          </button>
          <button className="btn ghost" onClick={() => give(0)} disabled={!f.amount || busy}>
            Free, give it all back
          </button>
        </div>
      ) : (
        <>
          <div className="row">
            <div className="fld"><input value={amt} inputMode="numeric" placeholder="he should pay"
                   onChange={e => setAmt(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} /></div>
            <button className="btn" disabled={amt === '' || +amt > f.amount || busy}
                    onClick={() => give(+amt)}>Give back Rs {Math.max(0, f.amount - (+amt || 0))}</button>
            <button className="btn ghost" onClick={() => setOpen(false)}>Cancel</button>
          </div>
          <div className="fld"><input value={note} placeholder="reason, for your own records only"
                 onChange={e => setNote(e.target.value)} /></div>
        </>
      )}
    </div>
  )
}
