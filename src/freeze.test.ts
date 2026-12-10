import { describe, it, expect, afterEach } from 'vitest'
import { amendCopy, slipDataFor, docFor, snapFor, printedStamp } from './rx'
import { renderSlip, printed } from './print/renderSlip'
import { course, courseUnitSd, reviewedUnitSd } from './course'
import { DOSE_WORD } from './data/forms'
import { profile } from './profile'
import type { Visit, Patient, RxLine, Drug, Form } from './types'

/**
 * A PRINTED SLIP NEVER CHANGES, AND AN UNPRINTED ONE NEVER BORROWS.
 *
 * At print the medicines (`snap`), the patient (`who`) and the heading (`doc`)
 * are frozen onto the visit, and every later render reads those copies. The
 * review of 10 Dec 2026 found the ways that rule leaked: an amendment carried
 * the old slip's patient and heading onto a new paper, a solo doctor's
 * heading was never frozen at all, a medicine with no bottle measure could
 * have one added after the fact, and a stored dose word printed unread.
 *
 * Nothing here opens a database. rx.ts is handed everything, which is why
 * these can run at all.
 */
const snap = { brand: 'PANADOL', strength: '500 mg', generic: 'Paracetamol', sd: '', sdReviewed: false, unitSd: '', form: 'tab' as const }
const line = (p: Partial<RxLine> = {}): RxLine => ({
  drugId: 'd1', dose: { m: 1, d: 0, n: 1 }, meal: 'after', days: 5, snap, ...p,
})
const visit = (p: Partial<Visit> = {}): Visit => ({
  id: 'v-original', patientId: 'p1', token: 7, status: 'done', createdAt: 1000,
  lines: [line()], tests: [], advice: [], ...p,
})
const patient = (p: Partial<Patient> = {}): Patient =>
  ({ id: 'p1', name: 'Wazir Ali', num: 185, age: '40', sex: 'M', ...p } as Patient)

const oldWho = { name: 'Wazeer Ali', num: 12, age: '39', sex: 'M' as const }
const oldDoc = { nameEn: 'Dr Old Heading', nameSd: '', degreesEn: 'MBBS', degreesSd: '', reg: '111' }

describe('an amendment is a new, unprinted prescription', () => {
  const original = visit({
    fee: { amount: 500 } as Visit['fee'], printedAt: 2000, dispensedAt: 3000, testsPaidAt: 2500,
    closedAt: 4000, closeNote: 'left', who: oldWho, doc: oldDoc,
    sentOn: { toPlace: 'CMC Hospital, Larkana', note: 'n', at: 1 },
    diagnoses: ['Fever'], vitals: { bp: '120/80' },
    lines: [line({ given: 10 }), line({ drugId: 'd2', given: 4 })],
  })
  const copy = amendCopy(original, 'v-new', 3, 9000)

  it('leaves behind everything that belongs to the paper already handed over', () => {
    for (const k of ['who', 'doc', 'sentOn', 'fee', 'printedAt', 'dispensedAt', 'testsPaidAt', 'closedAt', 'closeNote'])
      expect(copy, `the amendment still carries ${k}`).not.toHaveProperty(k)
  })

  it('shows no medicine as already handed over, and keeps what each line printed', () => {
    expect(copy.lines).toHaveLength(2)
    for (const l of copy.lines) {
      expect(l).not.toHaveProperty('given')
      expect(l.snap).toEqual(snap)
    }
    expect(copy.lines.map(l => l.drugId)).toEqual(['d1', 'd2'])
  })

  it('is its own waiting visit that names the one it corrects', () => {
    expect(copy.id).toBe('v-new')
    expect(copy.token).toBe(3)
    expect(copy.status).toBe('waiting')
    expect(copy.createdAt).toBe(9000)
    expect(copy.amendsId).toBe('v-original')
    expect(copy.patientId).toBe('p1')
    expect(copy.diagnoses).toEqual(['Fever'])
    expect(copy.vitals).toEqual({ bp: '120/80' })
  })

  it('does not touch the original', () => {
    expect(original.who).toEqual(oldWho)
    expect(original.lines[0].given).toBe(10)
    expect(original.printedAt).toBe(2000)
  })
})

describe('whose details a slip is drawn from', () => {
  const now = patient({ name: 'Wazir Ali', num: 185, age: '40', alert: 'penicillin' })

  it('an unprinted visit reads the live patient and doctor, whatever it carries', () => {
    // the shape the old amend() produced: unprinted, with another slip's copies
    const d = slipDataFor(visit({ status: 'waiting', who: oldWho, doc: oldDoc }), now, {})
    expect(d.patientName).toBe('Wazir Ali')
    expect(d.patientAge).toBe('40')
    expect(d.patientAlert).toBe('penicillin')
    expect(d.patientCode).toBe(slipDataFor(visit({ status: 'waiting' }), now, {}).patientCode)
    expect(d.doctor).toBeUndefined()
  })

  it('a printed visit reads its own frozen copies and not the record', () => {
    const d = slipDataFor(visit({ printedAt: 2000, who: oldWho, doc: oldDoc }), now, {})
    expect(d.patientName).toBe('Wazeer Ali')
    expect(d.patientAge).toBe('39')
    expect(d.patientAlert).toBeUndefined()
    expect(d.doctor?.nameEn).toBe('Dr Old Heading')
    expect(d.doctor?.reg).toBe('111')
  })

  it('the stamp laid over the visit is enough to print from, as both print paths do', () => {
    const stamp = printedStamp(undefined, oldWho, oldDoc)
    const d = slipDataFor({ ...visit({ status: 'waiting' }), ...stamp }, now, {})
    expect(d.patientName).toBe('Wazeer Ali')
    expect(d.doctor?.nameEn).toBe('Dr Old Heading')
  })

  it('a slip printed before the freeze existed still reads the record', () => {
    const d = slipDataFor(visit({ printedAt: 2000 }), now, {})
    expect(d.patientName).toBe('Wazir Ali')
    expect(d.doctor).toBeUndefined()
  })
})

/**
 * profile() answers one cached object for the life of the module, and with no
 * localStorage under vitest that object starts as the blank default. Writing
 * the heading fields onto it is therefore the whole stub; saveProfile is not
 * used because it raises a window event and there is no window here.
 */
describe('the solo doctor\'s heading is frozen like everybody else\'s', () => {
  const blank = { doctorEn: '', doctorSd: '', degreesEn: '', degreesSd: '', reg: '' }
  afterEach(() => { Object.assign(profile(), blank) })

  it('copies the profile, field for field, when the visit has no room doctor', () => {
    Object.assign(profile(), { doctorEn: 'Dr Solo', degreesEn: 'MBBS, FCPS', reg: 'PMDC 12345' })
    expect(docFor(visit())).toEqual({
      nameEn: 'Dr Solo', nameSd: '', degreesEn: 'MBBS, FCPS', degreesSd: '', reg: 'PMDC 12345',
    })
  })

  it('draws exactly the sheet the profile alone drew', () => {
    Object.assign(profile(), { doctorEn: 'Dr Solo', degreesEn: 'MBBS, FCPS', reg: 'PMDC 12345' })
    const v = visit({ status: 'waiting', createdAt: 1000 })
    const live = slipDataFor(v, patient(), {})
    expect(live.doctor).toBeUndefined()
    const frozen = slipDataFor({ ...v, ...printedStamp(undefined, undefined, docFor(v)), status: v.status }, patient(), {})
    expect(frozen.doctor).toBeDefined()
    expect(renderSlip({ ...frozen, visit: v })).toBe(renderSlip(live))
  })

  it('and a later correction in Setup does not reach a slip already printed', () => {
    Object.assign(profile(), { doctorEn: 'Dr Solo', reg: 'PMDC 12345' })
    const printedVisit = { ...visit(), ...printedStamp(undefined, undefined, docFor(visit())) }
    Object.assign(profile(), { reg: 'PMDC 99999' })
    expect(slipDataFor(printedVisit, patient(), {}).doctor?.reg).toBe('PMDC 12345')
  })
})

describe('a medicine with no route and no measure freezes as exactly that', () => {
  const bare: Drug = { id: 'd1', brand: 'BROFEX', strength: 'syrup', generic: 'Guaifenesin', sd: '', form: 'syr', unitSd: '' } as Drug
  const frozen = line({ dose: { m: 1, d: 0, n: 1 }, days: 5, snap: snapFor(bare) })

  it('says so in values the printer already reads as "none"', () => {
    expect(snapFor(bare).route).toBe('mouth')
    expect(snapFor(bare).mlPerDose).toBe(0)
    // 0 is still the ordinary 5 ml spoon: 2 a day x 5 ml x 5 days
    expect(course(frozen)).toEqual({ n: 50, unit: 'ml' })
  })

  it('so a measure added to the medicine afterwards does not change the reprint', () => {
    const later: Drug = { ...bare, mlPerDose: 2.5, route: 'eye' }
    const m = printed(frozen, later)
    expect(m.mlPerDose).toBe(0)
    expect(m.route).toBe('mouth')
    expect(course(frozen, m)).toEqual({ n: 50, unit: 'ml' })
  })

  it('while a snapshot from before the two fields were copied still asks the medicine', () => {
    const legacy = line({ snap: { brand: 'BROFEX', strength: 'syrup', generic: '', sd: '', sdReviewed: false, unitSd: '', form: 'syr' } })
    const m = printed(legacy, { ...bare, mlPerDose: 2.5, route: 'mouth' })
    expect(m.mlPerDose).toBe(2.5)
  })

  it('and a set value is frozen as itself', () => {
    expect(snapFor({ ...bare, mlPerDose: 2.5, route: 'mouth' }).mlPerDose).toBe(2.5)
    expect(snapFor({ ...bare, form: 'drop', route: 'eye' }).route).toBe('eye')
  })
})

describe('only a reviewed dose word prints', () => {
  const tab = DOSE_WORD.tab.sd, cap = DOSE_WORD.cap.sd, spoon = DOSE_WORD.syr.sd

  it('accepts the words the app itself writes', () => {
    expect(reviewedUnitSd(tab, 'tab')).toBe(tab)
    expect(reviewedUnitSd(cap, 'cap')).toBe(cap)
    expect(reviewedUnitSd(spoon, 'syr')).toBe(spoon)
    // a reviewed word stored against another form is still a reviewed word
    expect(reviewedUnitSd(spoon, 'tab')).toBe(spoon)
  })

  it('replaces anything else with the reviewed word for the form', () => {
    for (const junk of ['pill', '<b>x</b>', ' ' + tab, tab + ' ']) {
      expect(reviewedUnitSd(junk, 'tab')).toBe(tab)
      expect(reviewedUnitSd(junk, 'cap')).toBe(cap)
    }
    expect(reviewedUnitSd('', 'syr')).toBe(spoon)
    expect(reviewedUnitSd(undefined, 'syr')).toBe(spoon)
  })

  it('prints no Sindhi for a form that has no dose word, whatever is stored', () => {
    expect(reviewedUnitSd(tab, 'other')).toBe('')
    expect(reviewedUnitSd('pill', 'other')).toBe('')
  })

  it('on the slip and in the course total alike', () => {
    const junk = 'UNREVIEWED-WORD'
    const l = line({ snap: { ...snap, unitSd: junk } })
    expect(courseUnitSd(l)).toBe(tab)
    const out = renderSlip({
      visit: visit({ lines: [l] }), patientName: 'Wazir Ali', patientCode: '00185', drugs: {}, rxId: 'ABC123',
    })
    expect(out).not.toContain(junk)
    expect(out).toContain(tab)
  })

  it('knows every form the vocabulary has', () => {
    for (const f of Object.keys(DOSE_WORD) as Form[])
      expect(reviewedUnitSd(DOSE_WORD[f].sd, f)).toBe(DOSE_WORD[f].sd)
  })
})
