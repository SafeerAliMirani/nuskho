/**
 * THE PRESCRIPTION'S LOAD-BEARING PIECES, IN ONE FILE, BECAUSE TWO SCREENS
 * NOW PRESCRIBE.
 *
 * Until 11 Aug 2026 only Compose built a frozen snapshot, only Compose decided
 * whether a prescription was fit to print, and only Compose assembled the
 * SlipData the printer is handed. Then the second doctor got his own screen
 * (see building.ts), and the record holder started doing all three on behalf
 * of a mirror device.
 *
 * The rule that moved this code here rather than copying it: WHEN TWO
 * FUNCTIONS BUILD THE SAME SHAPE, SOMETHING MUST COMPARE THEM. The freeze()
 * loop and renderSlip's printed() fallback drifted apart exactly once, two
 * fields went missing from every printed eye drop for weeks, and the test at
 * the bottom of refer.test.ts now reads both literals from disk to stop a
 * recurrence. Copying this logic into building.ts would have created a third
 * literal that that test does not read. So there is one snapshot builder, one
 * readiness check and one SlipData builder, and both prescribing paths call
 * these.
 *
 * Nothing in this file touches the database. Everything is handed in, so it
 * can serve the solo screen, the wire path, and a unit test identically.
 */
import type { Visit, Patient, Drug, RxLine, RxSnap, WhoSnap, DocSnap } from './types'
import type { SlipData } from './print/renderSlip'
import type { DictEntry } from './data/dictionary'
import { doseSdFor, defaultRoute } from './data/forms'
import { doctorById } from './doctors'
import { patientCode } from './code'
import { destinationEn, destinationSd } from './refer'
import { firstImpossible } from './data/vitals'
import { profile } from './profile'

/** A line with no dose at all. The screen bumps it; the printer refuses it.
 *  An SOS line carries no schedule on purpose, so it is judged by its reason
 *  instead: "when needed, for X" is a complete instruction, an SOS line with no
 *  reason is the empty one. */
export const lineIsEmpty = (l: RxLine): boolean =>
  l.sos
    ? (!l.sosReason?.en || !(l.supply && l.supply > 0))   // a reason AND something to hand over
    : (!l.dose.m && !l.dose.d && !l.dose.e && !l.dose.n)

/**
 * Is this prescription fit for paper? Returns the index of the first offending
 * line, or -1 twice. Both prescribing paths ask THIS, so the mirror cannot
 * print a line the host screen would have refused.
 *
 * A line whose medicine cannot be named must not reach paper: either it
 * carries a printed snapshot with a name in it, or its drug is on the list
 * right now. Anything else prints a row with a dose and no medicine, which is
 * worse than not printing at all.
 */
export function linesReady(lines: RxLine[], drugs: Record<string, Drug>): {
  bad: number; nameless: number
} {
  return {
    bad: lines.findIndex(lineIsEmpty),
    nameless: lines.findIndex(l => !(l.snap?.brand || drugs[l.drugId]?.brand)),
  }
}

/**
 * Freeze one line's medicine onto the prescription itself.
 *
 * From this moment the slip no longer depends on the medicine list. Correct a
 * spelling, merge a duplicate or retire a medicine later and the paper in the
 * patient's hand still says exactly what it said, which is the only honest
 * answer to "what did you prescribe this patient in March".
 *
 * IT MUST COPY EVERY FIELD THE PRINTER READS. `route` and `mlPerDose` were
 * once missing here while printed(), the fallback for a line with no snap,
 * supplied both; every printed eye drop lost its route and printed the
 * plate-and-pill picture that means "after food". A field this literal forgets
 * is a field the patient never gets back, because from here the medicine list
 * is not consulted again. When a field is added to RxSnap it belongs here the
 * same day, and the literal-comparison test in refer.test.ts reads this exact
 * function to enforce that.
 *
 * AND IT MUST SAY "NONE" OUT LOUD. printed() in renderSlip.ts asks the live
 * medicine for `route` and `mlPerDose` when a snapshot is silent, because the
 * snapshots made before these two fields were copied are silent about
 * everything. A medicine that simply had no route or no measure froze as the
 * same silence, so setting 2.5 ml in the Review queue a month later changed
 * the total on a reprint while the pharmacy counter, which reads the snapshot
 * alone, kept the old one. So a medicine with nothing set freezes as the
 * value that already means nothing set: 'mouth' ("absent means by mouth", see
 * Route in types.ts, and the printer treats the two identically) and 0 ml
 * (course.ts counts anything not above zero as the ordinary 5 ml spoon). Only
 * a line whose medicine has gone from the list stays silent, and that line
 * cannot print at all: see linesReady.
 */
export function snapFor(g: Drug | undefined): RxSnap {
  return {
    brand: g?.brand ?? '', strength: g?.strength ?? '', generic: g?.generic ?? '',
    sd: g?.sd ?? '', sdReviewed: g?.sdReviewed === true, unitSd: g?.unitSd ?? '',
    form: g?.form ?? 'tab',
    route: g ? (g.route ?? 'mouth') : undefined,
    mlPerDose: g ? (g.mlPerDose ?? 0) : undefined,
  }
}

/** Freeze every unfrozen line. A line already frozen keeps its snapshot: the
 *  paper in the patient's hand must never quietly change meaning. */
export const freezeLines = (lines: RxLine[], drugs: Record<string, Drug>): RxLine[] =>
  lines.map(l => l.snap ? l : { ...l, snap: snapFor(drugs[l.drugId]) })

/**
 * A shelf entry becoming the doctor's own medicine, the same way on both
 * screens. The id is handed in so this file stays free of storage concerns.
 *
 * `sdReviewed: false` is the load-bearing line: a dictionary entry's Sindhi is
 * a candidate, not a verdict, and the person in this clinic still has to read
 * the word before it can print. And the route comes from the ROW first: the
 * shelf knows an eye drop from an ear drop and from the amoxicillin drops a
 * baby swallows, while `defaultRoute` answers "by mouth" for every drop there
 * is, and a mouth on an eye drop prints the plate-and-pill picture that means
 * after food.
 */
export function drugFromShelf(e: DictEntry, id: string): Drug {
  return {
    id, brand: e.brand, strength: e.strength, generic: e.generic,
    sd: e.sd, sdReviewed: false, form: e.form, addedAt: Date.now(),
    unitSd: doseSdFor(e.form), route: e.route ?? defaultRoute(e.form),
  }
}

/**
 * A READING THAT CANNOT BE A READING MUST NOT REACH PAPER.
 *
 * The vitals boxes took any well-formed number and printed it. 999/999 was
 * accepted, marked "higher than usual" like a real abnormal reading, and put
 * on the slip a chemist reads. The marking was the whole defence and it says
 * the same thing about a true emergency and a slipped thumb.
 *
 * This is the same gate `linesReady` is for a dose: not a judgement about the
 * patient, just a refusal to print a number no body produces. Emptying the box
 * clears it, and every number inside the generous bounds prints exactly as it
 * always did.
 */
export function vitalsBlocker(v: Visit): string | null {
  const bad = firstImpossible(v.vitals)
  return bad ? `${bad.en} reads "${(v.vitals ?? {})[bad.key]}", which is not a possible reading. Correct it or clear the box.` : null
}

/**
 * WHOSE NAME GOES ON THE PAPER, AND WHETHER THERE IS ONE.
 *
 * The setup wizard insists "a name has to print on every slip" and then offers
 * "skip for now, I am only looking". Nothing after that checked again, so a
 * doctor who skipped could prescribe all evening under an empty heading: a
 * sheet with medicines and no doctor is not a prescription any chemist should
 * fill. Both prescribing paths ask this before they freeze anything. A visit
 * in a building names its room's doctor; a solo visit names the profile.
 */
/**
 * The heading as a sheet will carry it, built in one place so the desk and the
 * phone cannot freeze it differently.
 *
 * A SOLO CLINIC GETS ONE TOO. This used to answer undefined when the visit had
 * no room doctor, which is every visit in a one-doctor clinic, so nothing was
 * frozen and every reprint read today's profile: a degree or a registration
 * number corrected in Setup rewrote the heading of slips printed months
 * before. The profile is copied here field for field as renderSlip reads it
 * when it is handed no doctor, so a solo slip looks exactly as it always did
 * and simply stops changing afterwards. Solo slips printed before this carry
 * no `doc` and keep reading the profile, as they always have.
 */
export function docFor(v: Visit): DocSnap {
  const room = doctorById(v.doctorId)
  if (room) return {
    nameEn: room.nameEn, nameSd: room.nameSd,
    degreesEn: room.degreesEn ?? '', degreesSd: room.degreesSd ?? '', reg: room.reg ?? '',
  }
  const p = profile()
  return {
    nameEn: p.doctorEn ?? '', nameSd: p.doctorSd ?? '',
    degreesEn: p.degreesEn ?? '', degreesSd: p.degreesSd ?? '', reg: p.reg ?? '',
  }
}

/**
 * AN AMENDMENT IS A NEW, UNPRINTED PRESCRIPTION, AND IT CARRIES NOTHING THAT
 * BELONGS TO THE PAPER ALREADY HANDED OVER.
 *
 * The medicines come across, frozen as they were, so the doctor corrects from
 * what the patient is actually holding. Everything that records an EVENT on
 * the original stays behind:
 *
 *   fee, token, testsPaidAt   paid once, against the original, and counted once
 *   closedAt, closeNote       the original's ending, not this one's
 *   dispensedAt, given        the pharmacy has not touched THIS slip, whatever
 *                             it handed over against the old one
 *   who, doc                  the patient and the heading AS PRINTED on the old
 *                             slip. Copied across, they printed on the new one
 *                             too, so an allergy typed between the two prints
 *                             was missing from the corrected paper while the
 *                             record said it was there.
 *   sentOn                    the referral belongs to the original visit, and
 *                             a copy of it let Undo on the amendment cancel
 *                             the other room's token.
 *
 * Pure, and here rather than in the screen, so a test can hold it to that.
 */
export function amendCopy(v: Visit, id: string, token: number, now: number): Visit {
  const {
    fee: _fee, token: _tok, closedAt: _c, closeNote: _n, dispensedAt: _d, testsPaidAt: _t,
    who: _who, doc: _doc, sentOn: _sent, printedAt: _p, ...rest
  } = v
  return {
    ...rest, id, token,
    lines: rest.lines.map(({ given: _g, ...l }) => l),
    status: 'waiting', createdAt: now, amendsId: v.id,
  }
}

export function slipDoctorMissing(v: Visit): string | null {
  const room = doctorById(v.doctorId)
  if (room) return room.nameEn.trim() ? null : 'This room’s doctor has no name yet. Set it in Setup, Staff.'
  return profile().doctorEn.trim() ? null : 'No doctor’s name is set, so nothing can print. Open Setup and enter the name that goes on the slip.'
}

/**
 * The stamp a visit gets the moment its paper comes out. Both paths write the
 * same one: printed, done, and any earlier ending cleared, because a token
 * that was cancelled at the desk and then called in and prescribed for has
 * ended in a prescription, not in a cancellation, and the day's figures must
 * not carry both.
 */
export const printedStamp = (lines?: RxLine[], who?: WhoSnap, doc?: DocSnap) => ({
  ...(lines ? { lines } : {}),
  // AND WHOSE NAME HEADED IT. Same reason, same breath: the heading used to be
  // read live from the doctors table on every assembly, so renaming a room's
  // doctor rewrote the attribution on slips printed weeks before.
  ...(doc ? { doc } : {}),
  // WHO IT WAS PRINTED FOR, frozen in the same write as the medicines.
  // Identity became correctable (patient.ts), and the moment it did, a slip
  // that reads its name from the live record stopped being a record of what
  // was printed. It is written here and only here, for the same reason the
  // snapshots are: printing is the act that makes a thing permanent.
  ...(who ? { who } : {}),
  printedAt: Date.now(), status: 'done' as const,
  closedAt: undefined, closeNote: undefined,
})

/**
 * Exactly what printSlip is given, assembled the same way for the doctor at
 * the record holder's keyboard and the doctor at his own screen. In a building
 * with several rooms the heading names the visit's own doctor; a solo visit
 * carries no doctorId and the profile prints, as always. sentTo is resolved
 * here rather than in the print module, which is handed data and never looks
 * anything up.
 */
export function slipDataFor(v: Visit, pt: Patient, drugs: Record<string, Drug>): SlipData {
  /* THE FROZEN COPIES COUNT ONLY ON A VISIT THAT HAS BEEN PRINTED. They are
     written by the print and by nothing else, so on an unprinted visit a `who`
     or a `doc` can only be something carried in from another slip, and
     believing it there prints one patient's old details on a new paper. */
  const frozen = !!v.printedAt
  // the frozen heading wins once there is one: see DocSnap in types.ts
  const room = (frozen ? v.doc : undefined) ?? doctorById(v.doctorId)
  /* WHAT THE PAPER SAYS, WHICH AFTER PRINTING IS NOT THE LIVE RECORD.
     A visit that has been printed carries its own copy of the patient, so a
     spelling corrected in October cannot change what this app says it printed
     in March, and a reprint still matches the slip in the patient's hand.
     Absent on every unprinted visit and on everything printed before the
     freeze existed, and both fall back to the record, exactly as before. */
  const w = frozen ? v.who : undefined
  return {
    visit: v,
    patientName: w?.name ?? pt.name,
    patientAge: w ? w.age : pt.age,
    patientSex: w ? w.sex : pt.sex,
    patientAlert: w ? w.alert : pt.alert,
    patientCode: patientCode(w?.num ?? pt.num), drugs, rxId: v.id.slice(-6),
    doctor: room ? {
      nameEn: room.nameEn, nameSd: room.nameSd,
      degreesEn: room.degreesEn, degreesSd: room.degreesSd, reg: room.reg,
    } : undefined,
    sentTo: v.sentOn
      ? { en: destinationEn(v.sentOn), sd: destinationSd(v.sentOn) }
      : undefined,
  }
}
