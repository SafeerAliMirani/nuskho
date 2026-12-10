import { renderOneSheet, type SlipData, type SheetPlan } from './renderSlip'
import { ensurePrintStyles, fontsReady } from './styles'
import { paper } from '../paper'

/**
 * How many medicines fit on one sheet is NOT a constant, and guessing it is how
 * rows ended up printing underneath the signature box.
 *
 * The budget changes per prescription and per sheet:
 *   - is there a diagnosis row, and how many vitals
 *   - how many tests and advice lines  (last sheet only)
 *   - how tall each Sindhi name wraps
 *   - last sheet (legend + tests + advice + handwriting area) vs continuation
 *     sheet (one thin bar) — these two are nowhere near the same size
 *
 * So we do not guess. Each candidate sheet is rendered off-screen at the real
 * paper size and measured. `.page` is `overflow:hidden`, which means a bad
 * layout is invisible on screen and only appears on paper; measuring is the
 * only honest check.
 */

/** Clear space we insist on between the last block and the footer. */
const GAP_MM = 1.6
/** Runaway guard. No real prescription comes near this. */
const MAX_SHEETS = 40

let host: HTMLDivElement | null = null
let pxPerMm = 0

function measureHost(): HTMLDivElement {
  ensurePrintStyles()
  if (host && host.isConnected) return host
  host = document.createElement('div')
  host.id = 'nuskho-measure'
  host.setAttribute('aria-hidden', 'true')
  document.body.appendChild(host)
  return host
}

function mm(v: number): number {
  if (!pxPerMm) {
    const probe = document.createElement('div')
    probe.style.cssText = 'position:absolute;height:100mm;width:1mm'
    measureHost().appendChild(probe)
    pxPerMm = probe.getBoundingClientRect().height / 100
    probe.remove()
  }
  return v * pxPerMm
}

/** True when this one sheet keeps every block clear of the footer. */
function sheetFits(d: SlipData, from: number, count: number,
                   compact: boolean, isLast: boolean, sheetNo: number): boolean {
  const h = measureHost()
  h.innerHTML = renderOneSheet(d, from, count, compact, isLast, sheetNo)
  const page = h.querySelector<HTMLElement>('.page')
  const foot = page?.querySelector<HTMLElement>('.foot')
  const pad = page?.querySelector<HTMLElement>('.pad')
  if (!page || !foot || !pad) return true

  const limit = foot.getBoundingClientRect().top - mm(GAP_MM)
  let bottom = pad.getBoundingClientRect().top
  for (const el of Array.from(pad.children) as HTMLElement[]) {
    if (!el.getClientRects().length) continue      // an empty block costs nothing
    bottom = Math.max(bottom, el.getBoundingClientRect().bottom)
  }
  return bottom <= limit
}

/**
 * Largest count that fits on this sheet, or 0.
 * Binary search, not a countdown: at 140 patients an evening the doctor waits
 * for this. Fit is monotonic in the row count for a fixed sheet role, and the
 * one role change (last sheet carries the trailing blocks) is tested first.
 */
function largestFit(d: SlipData, from: number, want: number,
                    compact: boolean, total: number, sheetNo: number): number {
  if (sheetFits(d, from, want, compact, from + want === total, sheetNo)) return want
  let lo = 1, hi = want - 1, best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    /**
     * THE SHEET ROLE MUST BE THE REAL ONE, AND IT WAS HARD-CODED TO FALSE.
     *
     * A last sheet carries the legend, the tests box, the advice box and the
     * handwriting strip. A continuation sheet carries one thin bar. They are
     * nowhere near the same size, which is the entire reason this module
     * measures instead of guessing a row count.
     *
     * Passing `false` here said "assume a continuation sheet" for every
     * candidate in the search. When the count it settled on happened to be all
     * the medicines left, that sheet WAS the last one, and its trailing blocks
     * had never been measured. They printed underneath the footer.
     *
     * Nothing on screen could show this: `.page` is overflow:hidden, so the
     * fault existed only on paper, at the bottom of a prescription, on the
     * default paper size.
     */
    if (sheetFits(d, from, mid, compact, from + mid === total, sheetNo)) { best = mid; lo = mid + 1 }
    else hi = mid - 1
  }
  return best
}

function allFit(d: SlipData, groups: number[], compact: boolean, total: number): boolean {
  let from = 0
  for (let k = 0; k < groups.length; k++) {
    if (groups[k] < 1) return false
    if (!sheetFits(d, from, groups[k], compact, from + groups[k] === total, k)) return false
    from += groups[k]
  }
  return true
}

/**
 * The fitting pass costs real time on a 12-medicine slip, so its result is
 * cached and warmed while the doctor is still choosing. The key covers every
 * field that can change a height.
 *
 * EVERY FIELD. A KEY THAT FORGETS ONE IS WORSE THAN NO CACHE AT ALL.
 *
 * This forgot five, and the way it fails is the reason this module exists. A
 * nine-medicine slip is planned and cached as one sheet with a millimetre to
 * spare. The doctor then types "dissolve in half a glass of water" under line
 * three, or the allergy into the care line. The key is byte-identical, so the
 * stale plan is returned, the extra lines are laid out on a sheet that was
 * measured without them, and `.page` is overflow:hidden — so the screen and
 * the preview both look perfect and the advice box and the handwriting strip
 * are simply missing from the paper. It fails only on paper, only at the
 * bottom, and only on a full prescription: exactly the fault the fitter was
 * written to prevent.
 *
 * So the rule is the same one `snapFor` obeys a file away: when a field is
 * added that the printer draws, it belongs in this list the same day.
 */
export function layoutKey(d: SlipData): string {
  return JSON.stringify([
    d.visit.lines.map(l => {
      const g = d.drugs[l.drugId]
      const m = l.snap ?? g
      return [l.drugId, l.dose.m, l.dose.d, l.dose.e ?? 0, l.dose.n, l.meal, l.days,
              m?.brand, m?.strength, m?.generic, m?.sd, m?.sdReviewed, m?.unitSd, m?.form,
              // where it goes changes the site picture and its label, and the bottle
              // measure changes the total; both read the way printed() reads them
              m?.route ?? g?.route, m?.mlPerDose ?? g?.mlPerDose,
              // the doctor's own line under the medicine: its own row in the name cell
              l.note,
              // an SOS line draws a reason and a cap instead of the dose cells
              l.sos, l.sosReason?.sd, l.sosReason?.en, l.supply, l.sosMax,
              // "left eye" replaces the meal picture and can wrap differently
              l.side]
    }),
    // BOTH diagnosis fields. The new one decides the height of the box (one
    // line per diagnosis); the old one still prints on every visit written
    // before dx.ts existed. The rule from batch 26 stands: a printed field
    // goes in this key the same day it starts printing.
    d.visit.diagnoses, d.visit.diagnosis,
    d.visit.vitals, d.visit.tests, d.visit.advice, d.visit.nextVisit,
    // the care band under the patient row: present or absent changes every
    // height below it, and the allergy's own length can wrap it to two lines
    d.patientAlert, d.visit.pregnant,
    d.patientName, d.patientAge, d.patientSex, d.patientCode,
    // a referral prints its own box, with the destination AND the reason in it
    d.visit.sentOn, d.sentTo?.en, d.sentTo?.sd,
    // whose name heads the sheet, in a building with several rooms
    d.doctor?.nameEn, d.doctor?.nameSd, d.doctor?.degreesEn, d.doctor?.degreesSd, d.doctor?.reg,
    paper(),   // page size and letterhead bands change every height on the sheet
  ])
}

let cached: { key: string; plan: SheetPlan } | null = null

/** Fire-and-forget: compute the plan now so the PRINT tap does not pay for it. */
export function warmPlan(d: SlipData): void {
  if (!d.visit.lines.length) return
  planSheets(d).catch(() => { /* the print path will just recompute */ })
}

export async function planSheets(d: SlipData): Promise<SheetPlan> {
  const key = layoutKey(d)
  if (cached && cached.key === key) return cached.plan
  const plan = await computePlan(d)
  cached = { key, plan }
  return plan
}

/**
 * Preference order:
 *   1. one sheet, comfortable spacing
 *   2. one sheet, compact spacing     — a second sheet gets lost; density does not
 *   3. the fewest sheets that fit, each filled before the next is started —
 *      but never leaving one lonely medicine by itself on the last sheet
 */
async function computePlan(d: SlipData): Promise<SheetPlan> {
  await fontsReady()
  const n = Math.max(1, d.visit.lines.length)

  if (sheetFits(d, 0, n, false, true, 0)) return { groups: [n], compact: false }
  if (sheetFits(d, 0, n, true, true, 0)) return { groups: [n], compact: true }

  // It needs more than one sheet. Fill each sheet as far as it goes, in both
  // spacings, and take whichever needs fewer sheets. Comfort wins a tie: once
  // the paper is being spent anyway, an illiterate patient reads a roomy slip
  // better than a dense one.
  const comfort = pack(d, n, false)
  const dense = pack(d, n, true)
  const compact = dense.length < comfort.length
  let groups = compact ? dense : comfort

  // A sheet holding one lonely medicine looks like a fault, and it is the sheet
  // most likely to be dropped on the way to the chemist. Try the smallest fix
  // first (pull one down from the sheet before it), then an even spread.
  if (groups.length > 1 && groups.some(g => g < 2)) {
    const moved = groups.slice()
    const last = moved.length - 1
    if (moved[last] < 2 && moved[last - 1] > 1) { moved[last - 1] -= 1; moved[last] += 1 }
    if (!moved.some(g => g < 2) && allFit(d, moved, compact, n)) groups = moved
    else {
      const even = balanced(n, groups.length)
      if (allFit(d, even, compact, n)) groups = even
    }
  }
  /* AND SAY SO WHEN IT STILL DOES NOT FIT.
     `pack` falls back to `|| 1` when even one medicine will not go on a sheet,
     which happens on a last sheet carrying a long tests list, a long advice
     block, the legend and the handwriting strip. The slip was then printed
     overfull, and since `.page` is overflow:hidden the bottom simply was not
     on the paper: the tests the lab is meant to run, or the advice, gone, with
     the screen and the preview both showing them.
     The only notice was a console.warn, which nobody in a clinic will ever
     see. A console warning is not a warning. */
  return { groups, compact, cramped: !allFit(d, groups, compact, n) }
}

/** Spread n medicines over s sheets, heavier at the front — the last sheet also
 *  carries the legend and the handwriting area, so it has the least room. */
function balanced(n: number, s: number): number[] {
  const base = Math.floor(n / s), extra = n % s
  return Array.from({ length: s }, (_, k) => base + (k < extra ? 1 : 0))
}

/** Fill sheet after sheet with as many medicines as measure to fit. */
function pack(d: SlipData, n: number, compact: boolean): number[] {
  const groups: number[] = []
  let from = 0
  while (from < n && groups.length < MAX_SHEETS) {
    const take = largestFit(d, from, n - from, compact, n, groups.length) || 1
    groups.push(take)
    from += take
  }
  if (from < n) {
    console.warn('[nuskho] slip too tall to paginate; printing the remainder cramped')
    groups.push(n - from)
  }
  return groups
}

/** Fitted markup, ready for #print-root or an on-screen preview. */
export async function renderFitted(d: SlipData): Promise<string> {
  const { renderSlip } = await import('./renderSlip')
  return renderSlip(d, await planSheets(d))
}
