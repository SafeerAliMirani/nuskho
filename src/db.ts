import Dexie, { type Table } from 'dexie'
import type { Patient, Visit, Drug, VisitStatus, Fee, RxSet, RxLine } from './types'
import { profile } from './profile'
import { FIRST_DOCTOR } from './doctors'
import { highWater, noteIssued, tokenHighWater, noteToken, CLINIC_DAY_SHIFT } from './safety'
import { isDemo } from './version'
import { chargesFor, chargeTotal } from './testfees'
import { INSTANT } from './data/vitals'
import { correct, refusal, type PatientPatch } from './patient'
import { household, phoneKey } from './household'
import { mergeRefusal, planMerge } from './merge'

// Everything is written the moment it changes. Load-shedding is normal here:
// power will cut mid-session and reopening Chrome must lose nothing.
class NuskhoDB extends Dexie {
  patients!: Table<Patient, string>
  visits!: Table<Visit, string>
  /** medicines the doctor typed himself — his list, not the shared catalogue */
  drugs!: Table<Drug, string>
  /** rolling local snapshots, three deep */
  snapshots!: Table<{ at: number; blob: string }, number>
  /** medicine sets the doctor named himself */
  sets!: Table<RxSet, string>

  constructor() {
    // The practice copy gets its OWN database, and this is not tidiness.
    // A doctor is shown the demo on his laptop, likes it, and later installs
    // the real thing on the same machine. If they shared a store, his practice
    // patients — typed to see what happens, half-real, wrong — would be sitting
    // in the clinic he then starts trusting. Separate names make that
    // impossible rather than unlikely.
    super(isDemo ? 'nuskho-practice' : 'nuskho')
    this.version(1).stores({
      patients: 'id, name, phone, createdAt, num',
      visits: 'id, patientId, createdAt, status, token',
      drugs: 'id, brand, pending',
    })
    // v2: outcomes other than 'done', the fee, city, and archived medicines.
    // Existing rows upgrade in place — a clinic mid-pilot loses nothing.
    this.version(2).stores({
      patients: 'id, name, phone, createdAt, num, city',
      visits: 'id, patientId, createdAt, status, token, closedAt',
      drugs: 'id, brand, pending, archived, verified',
    })
    // v3: a rolling local snapshot. It survives a crash or a bad restore, not a
    // dead disk — only an exported file does that.
    this.version(3).stores({
      patients: 'id, name, phone, createdAt, num, city',
      visits: 'id, patientId, createdAt, status, token, closedAt',
      drugs: 'id, brand, pending, archived, verified',
      snapshots: 'at',
    })
    // v4: sets the doctor saves himself
    this.version(4).stores({
      patients: 'id, name, phone, createdAt, num, city',
      visits: 'id, patientId, createdAt, status, token, closedAt',
      drugs: 'id, brand, pending, archived, verified',
      snapshots: 'at',
      sets: 'id, name, createdAt',
    })
  }
}

export const db = new NuskhoDB()

/** Crockford-ish sortable id. No dependency, no collisions in a clinic. */
export function uid(): string {
  return (
    Date.now().toString(36) +
    Math.random().toString(36).slice(2, 10)
  ).toUpperCase()
}

/** When the clinical day began: 4 am, so an evening that runs past midnight
 *  stays ONE day — same rule as safety.ts dayKey, or tokens would disagree
 *  with the queue about what "today" means. */
const startOfToday = () =>
  new Date(new Date(Date.now() - CLINIC_DAY_SHIFT).toDateString()).getTime() + CLINIC_DAY_SHIFT

export async function todaysVisits(): Promise<Visit[]> {
  const from = startOfToday()
  const v = await db.visits.where('createdAt').above(from).toArray()
  return v.sort((a, b) => a.token - b.token)
}

/**
 * Token counter resets each day.
 *
 * The high-water mark is kept outside the restorable set for the same reason
 * the patient number's is: a restore rewinds the table while the families it
 * rewound past are still holding the receipts. Two people answering to "eight"
 * in a full waiting room is the loudest bug this app can have.
 *
 * In a building with several rooms each room counts from one, because that is
 * how the corridor already works: "token 12 for Room 2". So the counter, and
 * its high-water guard, are per doctor when a doctor is named. The solo clinic
 * passes nothing and keeps the numbering it has always had.
 */
export async function nextToken(doctorId?: string): Promise<number> {
  const v = await todaysVisits()
  const mine = doctorId ? v.filter(x => (x.doctorId ?? FIRST_DOCTOR) === doctorId) : v
  const fromTable = mine.reduce((m, x) => Math.max(m, x.token), 0)
  const n = Math.max(fromTable, tokenHighWater(undefined, doctorId)) + 1
  noteToken(n, undefined, doctorId)
  return n
}

export { patientCode, parseCode, codeLength } from './code'
import { parseCode } from './code'

/**
 * The next patient number.
 *
 * Never reuse one. That number is printed on a slip and IS the patient's card,
 * so two people holding the same number is two people sharing an identity. The
 * table alone is not enough: restoring last night's backup rewinds it while the
 * families who were given today's numbers are still holding the paper. So the
 * high-water mark is kept outside the restorable set and only ever rises.
 * A gap in the numbering costs nothing.
 */
export async function nextPatientNum(): Promise<number> {
  const last = await db.patients.orderBy('num').last()
  const n = Math.max((last?.num ?? 0), highWater()) + 1
  noteIssued(n)
  return n
}

/**
 * The number on a slip, followed to the person it now means.
 *
 * A record folded into another (merge.ts) keeps its number as a signpost, so
 * a slip printed before the merge still opens the right history. The chain is
 * followed at most a few steps and never loops: mergeRefusal forbids merging
 * into a signpost, so every chain ends at a living record.
 */
export async function findByCode(code: string): Promise<Patient | undefined> {
  const n = parseCode(code)
  if (n === null) return undefined
  let p = await db.patients.where('num').equals(n).first()
  for (let hop = 0; p?.mergedInto && hop < 8; hop++) p = await db.patients.get(p.mergedInto)
  return p
}

/**
 * Everyone under this phone. Scans the table rather than hitting the index,
 * because the index holds the number as typed and one household has typed it
 * four ways; see household.ts. A few thousand rows, once per intake, at the
 * moment the desk pauses to type a phone: not worth a schema migration the
 * week before real patients go in.
 */
export async function findByPhone(phone: string): Promise<Patient[]> {
  if (!phoneKey(phone)) return []
  return household(phone, await db.patients.toArray())
}

/**
 * The merge, written. One transaction over both tables, re-read live, so a
 * visit taken at the desk while the admin was reading the two records still
 * lands on the survivor. Answers a sentence when it refused, null when done.
 */
export async function mergePatients(keepId: string, goneId: string, by: string): Promise<string | null> {
  let said: string | null = null
  await db.transaction('rw', db.patients, db.visits, async () => {
    const keep = await db.patients.get(keepId)
    const gone = await db.patients.get(goneId)
    if (!keep || !gone) { said = 'One of those records is no longer there.'; return }
    const no = mergeRefusal(keep, gone)
    if (no) { said = no; return }
    const plan = planMerge(keep, gone, by)
    if (!plan) { said = 'Those two cannot be merged.'; return }
    await db.visits.where('patientId').equals(gone.id).modify({ patientId: keep.id })
    await db.patients.put(plan.keep)
    await db.patients.put(plan.gone)
  })
  return said
}

/** Living records only: a signpost is not a patient. */
export const livingPatients = async (): Promise<Patient[]> =>
  (await db.patients.toArray()).filter(p => !p.mergedInto)

/** Same medicine, however it was spelled when it was entered. */
const drugKey = (d: Drug) =>
  `${d.brand} ${d.strength}`.toLowerCase().replace(/\s+/g, '').replace(/[.,-]/g, '')

/**
 * All medicines this doctor can prescribe.
 *
 * Our sample list is a STARTER, not a permanent addition. Once he has been
 * through setup, his list is whatever is in the database and nothing else —
 * otherwise "AUGMENTIN 625 mg" (ours) and "AUGMENTIN 625mg" (his) both appear
 * as separate chips, the duplicate guard cannot see they are the same medicine,
 * and both can land on one prescription.
 */
export async function doctorDrugs(seed: Drug[]): Promise<Drug[]> {
  const all = await db.drugs.toArray()
  const own = all.filter(d => !d.archived)     // archived leaves the picker, never the record
  const list = profile().ready ? own : [...seed, ...own]

  const byKey = new Map<string, Drug>()
  const seenId = new Set<string>()
  for (const d of list) {
    if (seenId.has(d.id)) continue
    seenId.add(d.id)
    // his own record always wins over ours: it is spelled the way he writes it
    const k = drugKey(d)
    if (!byKey.has(k) || !byKey.get(k)!.id.startsWith('own_')) byKey.set(k, d)
  }
  return [...byKey.values()]
}

/** How often he has actually prescribed each drug — the grid sorts by this. */
export async function usageCounts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  await db.visits.each(v => v.lines.forEach(l => { out[l.drugId] = (out[l.drugId] ?? 0) + 1 }))
  return out
}

/** Last visit summary for the doctor's screen. Never printed on the slip. */
export async function lastVisit(patientId: string, exceptVisitId?: string) {
  const vs = (await db.visits.where('patientId').equals(patientId).toArray())
    .filter(v => v.id !== exceptVisitId && v.printedAt)
    .sort((a, b) => b.createdAt - a.createdAt)
  return vs[0]
}


/* ---------------------------------------------------------------- medicines */

/** Loose enough to catch "AUGMENTIN 625MG" vs "Augmentin 625 mg". */
export const normDrug = (brand: string, strength = '') =>
  `${brand} ${strength}`.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * Medicines already on his list that look like what he is about to add.
 * Shown BEFORE the add, because one tap on an existing chip is the only thing
 * that stops the same drug existing under four spellings.
 */
export function similarDrugs(brand: string, strength: string, all: Drug[]): Drug[] {
  const key = normDrug(brand, strength)
  const nameOnly = brand.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!nameOnly) return []
  return all.filter(d => {
    if (d.archived) return false
    const k = normDrug(d.brand, d.strength)
    if (k === key) return true
    const n = d.brand.toLowerCase().replace(/[^a-z0-9]/g, '')
    return n === nameOnly || (n.length > 3 && nameOnly.length > 3
      && (n.startsWith(nameOnly) || nameOnly.startsWith(n)))
  })
}

/** Never deleted: a prescription in someone's hand may name it. */
export async function archiveDrug(id: string) {
  await db.drugs.update(id, { archived: true })
}

export async function unarchiveDrug(id: string) {
  await db.drugs.update(id, { archived: false })
}

/* ------------------------------------------------------------------- visits */

/**
 * WHICH ENDINGS CAN FOLLOW WHICH, IN ONE PLACE.
 *
 * There was no such place. `mayOpen` let any row be opened whatever its
 * status, the print path stamped `done` unconditionally, and the desk could
 * close a token that had already been prescribed for as "left" — so a patient
 * who walked out holding a slip appeared in the evening's figures as one who
 * gave up waiting, and the paper in his hand said otherwise.
 *
 * The rules, and the reasoning for each:
 *
 *   'done' is FINAL. A prescription was printed and is in somebody's hand;
 *   nothing said at the desk afterwards can unprint it. (Correcting one is
 *   what amend() is for: a new visit, not a rewritten ending.)
 *
 *   Every other ending can be undone back to 'waiting', because all of them
 *   are somebody's reading of a room and a person can misread a room: a
 *   patient marked 'left' who was in the toilet comes back and is called.
 *
 *   'seen' can still become any ending, including 'done' — being seen is not
 *   an ending at all, it is the middle.
 */
export function canBecome(from: VisitStatus, to: VisitStatus): boolean {
  if (from === to) return true
  if (from === 'done') return false
  return true
}

/** End a visit without a prescription. The token stops waiting; nothing is
 *  deleted. A visit that already printed is refused: see canBecome. */
export async function closeVisit(id: string, status: VisitStatus, note?: string): Promise<boolean> {
  /* READ AND WRITE TOGETHER, or 'done' is not final after all. The status was
     read, judged by canBecome, and written in three separate steps. A print
     landing in between stamped 'done' and was then overwritten: the patient
     walks out holding a slip and the evening's count says he left without one.
     canBecome is the rule; a transaction is what makes it true. */
  return db.transaction('rw', db.visits, async () => {
    const v = await db.visits.get(id)
    if (!v || !canBecome(v.status, status)) return false
    await db.visits.update(id, { status, closedAt: Date.now(), closeNote: note?.trim() || undefined })
    return true
  })
}

export async function setFee(id: string, fee: Fee | undefined) {
  await db.visits.update(id, { fee })
}

/** The doctor reduces a fee. What that MEANS depends on whether the money was
 *  ever taken: a collected fee produces a refund the counter owes back; a fee
 *  still due simply becomes a smaller debt. Computing a "refund" of money that
 *  was never collected made the drawer count itself short. */
export async function grantDiscount(id: string, newAmount: number, note?: string): Promise<boolean> {
  /* THE DRAWER IS COUNTED AGAINST THIS, so it reads and writes in one
     transaction. Outside one, a payment the counter recorded between the read
     and the write was turned back into a debt: the money is in the drawer, the
     visit says it is owed, and the day's figures are short by the whole fee.
     The money being real is what makes this worth a transaction rather than a
     cleverer merge.

     AND ONCE MONEY HAS BEEN HANDED BACK, THIS STOPS. The paid branch
     recomputed the refund from the original amount and cleared refundedAt, so
     a second reduction made money already returned owed all over again: 300
     reduced to 250 after 200 was handed back asked the counter for 250 more. A
     visit records one refund and whether it was paid out, with nowhere to
     record a partial one, so the honest answer is to refuse rather than invent
     a number the drawer will be judged against. */
  return db.transaction('rw', db.visits, async () => {
    const v = await db.visits.get(id)
    if (!v?.fee) return false
    if (v.fee.refundedAt) return false
    const want = Math.max(0, newAmount)
    if (v.fee.state === 'due') {
    // nothing was collected, so nothing can be owed back: the debt shrinks
    await db.visits.update(id, {
      fee: { ...v.fee, amount: want, refund: undefined, refundedAt: undefined,
             refundNote: note?.trim() || undefined,
             state: want === 0 ? 'waived' : 'due' },
      })
      return true
    }
    if (v.fee.amount === 0) return false   // free from the start: nothing to reduce
    const back = Math.max(0, v.fee.amount - want)
    await db.visits.update(id, {
    // cancelling a full waive puts the state back to paid: the money was
    // collected and is being kept, so calling it waived was a lie in figures
      fee: { ...v.fee, refund: back || undefined, refundNote: note?.trim() || undefined,
             refundedAt: undefined, state: back === v.fee.amount ? 'waived' : 'paid' },
    })
    return true
  })
}

/**
 * THE DESK SAYS THE MONEY CAME IN, AND SAYS NOTHING ELSE.
 *
 * The desk used to write back the whole fee as its own row last showed it,
 * with the state changed to paid. If the doctor had just reduced a due fee
 * from 500 to 300 and the row had not refreshed, "Rs 500 received" wrote 500
 * paid and erased both the reduction and his note. So the fee is read again
 * inside the transaction and only the state and the time are changed on it.
 * The fee as it now stands is handed back, so the screen can say what was
 * actually recorded when that is not what the button said. A fee that is no
 * longer due comes back exactly as it is, untouched.
 */
export async function markFeePaid(id: string): Promise<Fee | undefined> {
  return db.transaction('rw', db.visits, async () => {
    const live = await db.visits.get(id)
    if (!live?.fee) return undefined
    if (live.fee.state !== 'due' || live.fee.amount <= 0) return live.fee
    const fee: Fee = { ...live.fee, state: 'paid', at: Date.now() }
    await db.visits.update(id, { fee })
    return fee
  })
}

/** The counter handed the refund back. Read and written together, for the
 *  same reason as grantDiscount, and refused when nothing is owed back or it
 *  was already handed back: a second tap must not move the time of the first. */
export async function markRefunded(id: string): Promise<boolean> {
  return db.transaction('rw', db.visits, async () => {
    const v = await db.visits.get(id)
    if (!v?.fee || !v.fee.refund || v.fee.refundedAt) return false
    await db.visits.update(id, { fee: { ...v.fee, refundedAt: Date.now() } })
    return true
  })
}

/** Patients who are owed money and have not collected it yet. */
export const owedRefund = (v: Visit) => !!v.fee?.refund && !v.fee.refundedAt

/** The day, as the doctor's panel will eventually count it. */
export async function daySummary(visits: Visit[]) {
  /* AN AMENDED SLIP IS THE SAME PATIENT, NOT A SECOND ONE.
     Correcting a prescription makes a new visit row that carries the old
     one's readings so they print again. Counted naively it was a second
     patient, a second slip, a second set of test money owed, and a standing
     "no fee recorded" nobody could clear, every time a slip was corrected. */
  const firsts = visits.filter(v => !v.amendsId)
  /* AND THE COUNTS BELOW USE THE SAME POPULATION AS THE TOTAL ABOVE IT.
     `by()` closed over the unfiltered list while `total` and `printed` used
     `firsts`, so a row that said "20 tokens" could be followed by statuses
     adding up to 22, in the same sentence, on the desk's own screen. */
  const by = (s: VisitStatus) => firsts.filter(v => v.status === s).length
  const fees = firsts.map(v => v.fee).filter(Boolean) as Fee[]
  return {
    total: firsts.length,
    printed: firsts.filter(v => v.printedAt).length,
    waiting: by('waiting'),
    seen: by('seen'),
    left: by('left'),
    cancelled: by('cancelled'),
    referred: by('referred'),
    collected: fees.filter(f => f.state !== 'due').reduce((a, f) => a + f.amount, 0)
             - fees.reduce((a, f) => a + (f.refundedAt ? (f.refund ?? 0) : 0), 0),
    toRefund: fees.filter(f => f.refund && !f.refundedAt).reduce((a, f) => a + (f.refund ?? 0), 0),
    refundCount: fees.filter(f => f.refund && !f.refundedAt).length,
    waived: fees.filter(f => f.state === 'waived').length,
    due: fees.filter(f => f.state === 'due').reduce((a, f) => a + f.amount, 0),
    /* A visit with no fee is "unrecorded" only where a fee was expected. In a
       clinic that does not charge, every visit has no fee and that is the
       correct state, not a hundred pieces of missing paperwork. */
    /* A visit with no fee is "unrecorded" only where a fee was expected, and
       that is asked of the TOKEN rather than of today's setting: a clinic that
       saw people free for a month and later began charging must not have that
       whole month reappear as missing paperwork. */
    unrecorded: firsts.filter(v => !v.fee && !v.noFee && v.status !== 'waiting').length,

    /* Tests done in the clinic, kept apart from the consultation fee in every
       figure. A clinic that cannot tell the two apart cannot tell whether the
       strip machine pays for itself. Owed until the compounder marks it taken,
       because money nobody collected must never look collected. */
    /* Taken: the frozen amount, falling back to today's price list only for
       visits paid before this field existed. Money already in the drawer is not
       re-priced by an edit to the list hours later. */
    testsTaken: firsts.filter(v => v.testsPaidAt)
                      .reduce((a, v) => a + (v.testsPaidAmount ?? chargeTotal(chargesFor(v.vitals, INSTANT))), 0),
    testsOwed: firsts.filter(v => !v.testsPaidAt)
                     .reduce((a, v) => a + chargeTotal(chargesFor(v.vitals, INSTANT)), 0),
    testsOwedCount: firsts.filter(v => !v.testsPaidAt && chargesFor(v.vitals, INSTANT).length).length,
  }
}

/** The compounder took the money for the tests, outside the room, after. */
export async function markTestsPaid(visitId: string): Promise<void> {
  // the amount is frozen with the moment: see testsPaidAmount in types.ts
  await db.transaction('rw', db.visits, async () => {
    const live = await db.visits.get(visitId)
    if (!live) return
    // A second tap must not move the time or take today's price list to money
    // that is already in the drawer at the price it was taken at.
    if (live.testsPaidAt) return
    await db.visits.update(visitId, {
      testsPaidAt: Date.now(),
      testsPaidAmount: chargeTotal(chargesFor(live.vitals, INSTANT)),
    })
  })
}


/* ------------------------------------------------------------------- sets */

/**
 * A PATIENT'S DETAILS, CORRECTED. The only write in the app that changes
 * identity after the fact, so it is the one that is transactional, re-reads
 * the live row, and refuses rather than guesses.
 *
 * It re-reads inside the transaction because the desk's copy of the patient
 * can be a minute old — the room may have written an allergy onto the same
 * record while the correction box was open — and a whole-record put would
 * throw that away. The rules module decides WHAT changes; this decides only
 * that it is written safely, once, against the row as it stands.
 *
 * Answers a sentence when it refuses, and null when it worked, matching the
 * `guard` contract the desk already uses.
 */
export async function correctPatient(id: string, patch: PatientPatch, by: string): Promise<string | null> {
  let said: string | null = null
  await db.transaction('rw', db.patients, async () => {
    const live = await db.patients.get(id)
    if (!live) { said = 'That patient is no longer in the records.'; return }
    const no = refusal(live, patch)
    if (no) { said = no; return }
    const r = correct(live, patch, by)
    if (!r) { said = 'Nothing was changed.'; return }
    const { name, age, sex, phone, city, corrections } = r.next
    await db.patients.update(id, { name, age, sex, phone, city, corrections })
  })
  return said
}

export const listSets = () => db.sets.orderBy('name').toArray()

/** Saved from a prescription he has just written, under a name he types. */
export async function saveSet(name: string, lines: RxLine[]): Promise<void> {
  // Everything that makes the line what it is, and nothing about the visit.
  // SOS, side and the note used to be dropped here, so a set saved from an
  // SOS prescription came back as a scheduled line with no dose at all.
  const clean = lines.map(l => ({
    drugId: l.drugId, dose: { ...l.dose }, meal: l.meal, days: l.days,
    ...(l.side ? { side: l.side } : {}),
    ...(l.note ? { note: l.note } : {}),
    ...(l.sos ? { sos: true, sosReason: l.sosReason, supply: l.supply, sosMax: l.sosMax } : {}),
  }))
  if (!name.trim() || !clean.length) return
  await db.sets.put({ id: uid(), name: name.trim(), createdAt: Date.now(), lines: clean })
}

export const deleteSet = (id: string) => db.sets.delete(id)
