import { chargesFee } from './profile'
import { cleanName, cleanPhone, cleanAge, cleanCity, cleanSex } from './fields'
import {
  db, uid, nextToken, nextPatientNum, findByCode, findByPhone, patientCode, closeVisit, markRefunded, owedRefund,
  daySummary, todaysVisits, markTestsPaid, doctorDrugs, lastVisit, correctPatient,
} from './db'
import { formulary } from './data/formulary'
import { dictionary } from './data/dictionary'
import { linesReady, freezeLines, slipDataFor, drugFromShelf, slipDoctorMissing, printedStamp, vitalsBlocker , docFor} from './rx'
import { whoFor, cleanPatch, printedCount, type PatientPatch } from './patient'
import { dxList, dxText, dxPatch } from './dx'
import { checkRolePin, can, ROLE_NAME, type Role } from './roles'
import { activeDoctors, isSitting, setSitting, multiRoom, doctorById, visitDoctorId } from './doctors'
import { course } from './course'
import { printToken } from './print/print'
import { paper } from './paper'
import { onSignal, signal, setRelay, deliverFromWire, type Signal } from './ui/bus'
import { storeKind, storeSeesTheDay, type Store } from './store'
import { chargesFor, chargeTotal } from './testfees'
import { staffRoles } from './staff'
import { INSTANT } from './data/vitals'
import { hostSosReason, hostTests, hostAdvice, knownVital } from './wirepure'
import type { FeeState, VisitStatus, RxLine, Form, Route } from './types'

/**
 * THE BUILDING, ON ITS OWN WIFI.
 *
 * One machine in the clinic HOLDS THE RECORDS: the same browser database the
 * solo product has always used, chosen by a human in Setup, marked in its own
 * localStorage and nowhere else. Every other device — the receptionist's
 * phone, the compounder's two phones, the pharmacy counter's handsets — is a
 * MIRROR: a door and a screen, holding nothing. A mirror that is stolen,
 * dropped in a canal or sold tomorrow carries no records, because no record
 * was ever written to it.
 *
 * Between them sits the wifi hub (tools/wifi-hub.mjs), which is deliberately
 * a dumb relay: it stamps who said what and passes it on. It stores nothing
 * and understands nothing.
 *
 * HOW A MIRROR GETS ANYTHING DONE: it asks. Every action is an INTENT sent to
 * the record holder — "add this patient", "mark this line given" — and the
 * record holder applies it through the exact same functions the solo product
 * uses, then pushes fresh state back. One writer, one database, no merging,
 * no conflicts, no sync engine to trust. If the record holder's machine is
 * off, the mirrors say so honestly and the paper pad takes over, which is
 * exactly what happens today when the one laptop is off.
 *
 * WHAT CROSSES THE WIRE, AND WHAT NEVER DOES. The queue a mirror shows is
 * what the desk's paper register already shows the room: names, numbers,
 * money state. Medicine lines cross ONLY to a device signed in as pharmacy,
 * and only for printed slips — the same lines the patient is carrying past
 * that counter on paper. Diagnoses, vitals and prescription detail cross to
 * exactly one further place, since 11 Aug 2026: a device signed in as
 * DOCTOR, for HIS OWN ROOM's patients only, after his PIN. The second doctor
 * prescribes at his own screen now, and what crosses to that screen is what
 * his own paper pad would hold anyway. The room check happens HERE, on the
 * record holder, on every single ask; a mirror never gets to choose whose
 * patient it reads. And nothing here ever touches the internet: the socket
 * is same-origin on the building's own wire.
 *
 * The PINs stay where they live. A mirror's sign-in sends the typed PIN to
 * the record holder, which checks it against its own stored hash. No hash is
 * copied to phones, and no session survives on a phone beyond the sitting.
 */

/* ------------------------------------------------------------------ wire types */

export type WireFee = {
  amount: number; state: FeeState
  refund?: number; refundNote?: string; refundedAt?: number
}

export type WireVisit = {
  id: string; token: number; status: VisitStatus; urgent?: boolean
  name: string; code: string; createdAt: number
  doctorId?: string
  printedAt?: number; dispensedAt?: number
  fee?: WireFee
  hasVitals: boolean
  linesN: number
  /**
   * MONEY FOR A TEST DONE IN THE ROOM, AND WHY IT HAD TO CROSS THE WIRE.
   *
   * The compounder does the sugar, tells the doctor the number, and takes Rs
   * 100 to Rs 300 from the patient on his way out. That is his job and his
   * phone is where he does it, and until now the phone could neither record
   * the reading nor see the charge. The tour running ON that phone promised
   * both. Every evening worked from a phone, that money walked out of the door.
   *
   * DERIVED, never stored: the charge exists because a reading exists, so a
   * reading deleted at the machine stops being charged for here too. Sent only
   * to a role holding `tests`, which is the compounder and the doctor, and
   * never to the counter or the pharmacy.
   */
  tests?: { key: string; en: string; amount: number }[]
  testsPaid?: boolean
}

/** One member of a household, as the desk phone lists them. Name and number
 *  the queue already shows this role; age, sex and village to tell a
 *  grandmother from a grandchild with the same name. */
export type WirePerson = {
  code: string; name: string; age?: string; sex?: 'M' | 'F'; city?: string
}

export type WireDoctor = {
  id: string; nameEn: string; nameSd: string; room: string; fee: number; sitting: boolean
}

export type WireState = {
  visits: WireVisit[]
  doctors: WireDoctor[]
  multi: boolean
  /** whether the medical store is the clinic's own or a shop renting space */
  store: Store
  /** false in a clinic that does not charge for the consultation, so a phone
   *  at the door draws no fee box either. The setting lives on the record
   *  holder; a mirror is told, never asked. */
  fees: boolean
  sums: { total: number; printed: number; waiting: number; collected: number; toRefund: number; due: number }
}

export type WireRxLine = {
  brand: string; strength: string; n: number; unit: string; days: number; given?: number
}
export type WireRx = { visitId: string; lines: WireRxLine[] }[]

/** One prescription, sent back to a rented store that asked for it by number. */
export type WireSlip = {
  id: string; token: number; name: string; code: string
  printedAt?: number; dispensedAt?: number
  lines: WireRxLine[]
}

/** One medicine on the doctor's own list, as his mirror screen picks from
 *  it. Display and composing fields only: the Sindhi, the unit words and the
 *  snapshot all stay with the record holder, which is the only place a
 *  prescription is ever frozen. */
export type WireMed = {
  id: string; brand: string; strength: string; generic: string
  form: Form; route?: Route
}

/** A doctor's mirror asking to see his own patient. Everything his paper pad
 *  would hold, and nothing about anyone else's room. */
export type WireOpenVisit = {
  id: string; token: number; status: VisitStatus; urgent?: boolean
  printedAt?: number
  patient: { name: string; age?: string; sex?: 'M' | 'F'; code: string; alert?: string }
  /**
   * How many prescriptions this patient already has on paper, ANYWHERE in the
   * clinic. One integer, and the correction box on the phone needs it to be
   * true: it tells the doctor that slips already printed keep the details they
   * were printed with, and a sentence that says "one" when there are six is a
   * sentence that gets ignored the next time it matters. It is a count and
   * never a list — no dates, no rooms, no medicines — so it says nothing about
   * anyone else's consultations.
   */
  printedForPatient: number
  /** every diagnosis on this visit, already resolved from both fields */
  diagnoses: string[]
  pregnant?: boolean
  vitals?: Record<string, string>
  lines: RxLine[]
  tests: string[]
  advice: string[]
  nextVisit?: string
  prev?: { at: number; diagnosis?: string; brands: string[] } | null
}

export type IntentKind =
  | 'addPatient' | 'openByCode' | 'closeVisit' | 'setVitals' | 'markRefunded' | 'setCare'
  | 'clearVital'
  | 'setGiven' | 'giveAll' | 'reopen' | 'reprint' | 'setSitting' | 'openSlip'
  | 'markTestsPaid'
  | 'openVisit' | 'saveRx' | 'printRx' | 'myMeds' | 'takeMed'
  | 'fixPatient' | 'household'

/** Which permission each intent needs, checked by the record holder against
 *  the ROLE the mirror signed in as. One list, same as roles.ts: nothing
 *  decides twice. */
const NEED: Record<IntentKind, Parameters<typeof can>[0]> = {
  addPatient: 'money', openByCode: 'money', closeVisit: 'queue', setVitals: 'queue',
  markRefunded: 'money', setGiven: 'dispense', giveAll: 'dispense', reopen: 'dispense',
  reprint: 'money', setSitting: 'queue', openSlip: 'dispense',
  // the person who did the test is the person who collects for it
  markTestsPaid: 'tests',
  // the second doctor's screen. All of these ALSO pass the room check inside
  // applyIntent: 'prescribe' says he is a doctor, the doctorId on his sitting
  // says which one, and another room's patient answers as if it did not exist.
  openVisit: 'prescribe', saveRx: 'prescribe', printRx: 'prescribe', setCare: 'prescribe',
  // He may DELETE a reading he can see is impossible, and may not type one:
  // entering vitals from the room is a deliberate exclusion (decisions.md),
  // but a doctor refused a print because of somebody else's typo, on a screen
  // with no way to fix it, is a doctor stranded mid-consultation.
  clearVital: 'prescribe',
  myMeds: 'prescribe', takeMed: 'medicines',
  /* CORRECTING A NAME IS A DOOR JOB, so it needs what the door needs.
     'money' is held by the counter, the compounder and the doctor — the three
     people who ever see the patient and the slip together — and not by the
     pharmacy, which reads printed slips and has no business rewriting who a
     patient is. Same permission as taking him in, because it is the same act
     done thirty seconds late. */
  fixPatient: 'money',
  /* The family under a phone, for the desk at the door. The same permission
     as taking a patient in, because it IS taking a patient in: the list
     carries the same name-and-number the queue already shows this role. */
  household: 'money',
}

/** The roles a device on the wire may hold. The Nuskho role changes identity
 *  and stays at the record holder's machine.
 *
 *  THE DOCTOR JOINED THIS LIST ON 11 AUG 2026, reversing the launch decision
 *  that he prescribes only at the record holder's keyboard. Safeer chose
 *  "Build it". What did NOT change is the constitution: his screen is still a
 *  mirror that holds nothing. The record holder keeps the only database,
 *  writes every line, freezes every snapshot and allocates every number; the
 *  doctor's device composes in memory, asks, and prints what it is handed
 *  back, exactly the way the token slip has always printed on phones. */
export const MIRROR_ROLES: Role[] = ['doctor', 'counter', 'compounder', 'pharmacy', 'clinicadmin']

/* ------------------------------------------------- the bell, across machines
 *
 * A chime is not a record, but it still names a person and a number, and a
 * message bus is exactly the sort of convenience through which the rules about
 * who may know what get quietly broken. So the same question is asked of a
 * signal as of everything else that leaves this machine: may this role hear it?
 *
 * The refund one is the sharp case. "Give back Rs 200 to Ali, number 14" is
 * money, and the rented medical store downstairs has no business hearing it.
 */
const SAY_NEEDS: Record<Signal['kind'], 'queue' | 'money' | 'dispense'> = {
  bell: 'queue',       // the doctor calling the desk in
  coming: 'queue',     // the desk answering him
  patient: 'queue',
  urgent: 'queue',
  seen: 'queue',
  refund: 'money',
  printed: 'dispense', // and the queue too, see below
}

/** Who this signal is allowed to reach. */
function saySeenBy(kind: Signal['kind'], role: Role): boolean {
  if (kind === 'printed') {
    // a slip is ready: the room and the desk want to know, and so does a
    // pharmacy that is part of this clinic. A rented store does not get the
    // day's roll one chime at a time, for the same reason it is not pushed
    // the day's medicine lines.
    return can('queue', role) || (can('dispense', role) && storeSeesTheDay())
  }
  return can(SAY_NEEDS[kind], role)
}

/**
 * What a PHONE may raise.
 *
 * Deliberately two things, and both of them are pure nudges with no record
 * behind them: the bell, and the answer to it. Everything else on that list
 * means something was written down, and a thing that was written down is
 * announced by the machine that wrote it. A phone that could raise "number 14
 * printed" could announce a slip that does not exist.
 */
const MIRROR_MAY_SAY: Signal['kind'][] = ['bell', 'coming']

/* -------------------------------------------------------------- mode detection */

const HOST_KEY = 'nuskho.hostHere'

let mode: 'off' | 'host' | 'mirror' = 'off'
let onWire_local = false

export const buildingMode = () => mode

/** True only on the machine actually running the wire. The offer to become
 *  the record holder appears there and nowhere else: a phone that took it
 *  would become a second record holder holding nothing. */
export const hubIsLocal = () => onWire_local

export function hostHere(): boolean {
  try { return localStorage.getItem(HOST_KEY) === '1' } catch { return false }
}

export function setHostHere(v: boolean): void {
  try { v ? localStorage.setItem(HOST_KEY, '1') : localStorage.removeItem(HOST_KEY) } catch { /* ignore */ }
}

/**
 * Called once before the app renders. The ONLY signal that this copy is
 * inside a building is the hub answering /hub.json on our own origin. The
 * clinic folder (file://) cannot answer, the public web copy answers with the
 * app's own HTML which fails to parse, so both stay exactly what they were.
 */
/**
 * True when the hub probe ERRORED rather than answered. An answered "not a
 * hub" (the public website, a 404) is knowledge; a dropped fetch is not, and
 * the difference decides whether the offline worker may register. One wifi
 * blip between the HTML arriving and this probe used to leave mode 'off', and
 * the very next line of main.tsx installed the cache-first worker on the hub
 * origin, pinning the phone to tonight's build for ever. An iPhone has no way
 * to unregister a service worker that anyone in a clinic would find.
 */
let probeUnsure = false
export const buildingUnknown = (): boolean => probeUnsure

export async function initBuilding(): Promise<void> {
  if (!location.protocol.startsWith('http')) return
  // Three tries, briefly spaced. The wifi blink this rides out is seconds
  // long; anything longer is answered honestly by probeUnsure instead.
  let j: { hub?: unknown; local?: unknown } | null = null
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch('/hub.json', { cache: 'no-store' })
      j = await r.json()
      break
    } catch {
      if (i === 2) { probeUnsure = true; return }
      await new Promise(res => setTimeout(res, 400 * (i + 1)))
    }
  }
  if (j?.hub !== true) return
  onWire_local = j.local === true
  mode = hostHere() ? 'host' : 'mirror'
  connect()
  if (mode === 'host') startHost()
  else startMirror()
}

/* ------------------------------------------------------------------ the socket */

type Msg = Record<string, unknown> & { t: string; from?: number; to?: number }

let ws: WebSocket | null = null
const listeners = new Set<(m: Msg) => void>()

function send(m: Record<string, unknown>): void {
  if (ws?.readyState === 1) ws.send(JSON.stringify(m))
}

function connect(): void {
  const url = location.origin.replace(/^http/, 'ws') + '/bus'
  ws = new WebSocket(url)
  resumedThisSocket = false
  ws.onmessage = e => {
    let m: Msg
    try { m = JSON.parse(String(e.data)) } catch { return }
    for (const h of [...listeners]) h(m)
  }
  // The wifi hiccups, the phone locks, the hub restarts: the socket comes
  // back by itself and the sitting resumes. Nobody re-pairs anything.
  const again = () => setTimeout(connect, 1500 + Math.random() * 1500)
  ws.onclose = again
  ws.onerror = () => { try { ws?.close() } catch { /* onclose reconnects */ } }
}

/* ---------------------------------------------------------------- the mirror */

export type AuthResult =
  | { ok: true; role: Role; doctorId?: string }
  | { ok: false; why: string }

let hostId = 0
let hostSeen = 0
/**
 * WHICH JOBS THIS BUILDING HAS, HEARD BEFORE ANYBODY SIGNS IN.
 *
 * The mirror's front door only offers the jobs the building employs, and it was
 * reading that list from the PHONE's own storage, where a phone that has never
 * been used has nothing. The default is the doctor alone, and a doctor cannot
 * sign in on a phone, so a brand new phone joined the wifi and was offered NO
 * DOOR AT ALL. The first thing a clinic would ever do with a phone was the one
 * thing that could not work.
 *
 * The list rides on the host's own heartbeat, which every mirror already hears
 * without signing in. It is a list of job types in a building, so it is neither
 * clinical nor personal, and anybody standing in the corridor can see the same
 * thing by looking at the desks.
 */
let hostStaff: Role[] | null = null
/** The rooms, off the same heartbeat: a doctor picking his own name at the
 *  door needs the list before anybody signs in. Names and room numbers are
 *  what the letterhead and the signboard outside already say. */
let hostDocs: { id: string; nameEn: string; nameSd: string; room: string }[] | null = null
let sid = ''
let lastAuth: { role: Role; pin: string; doctorId?: string } | null = null
let reqN = 0
let resumedThisSocket = false
const pending = new Map<number, (m: Msg) => void>()

let stateCb: ((s: WireState) => void) | null = null
let rxCb: ((r: WireRx) => void) | null = null
let upCb: ((up: boolean) => void) | null = null
let errCb: ((why: string) => void) | null = null
let expiredCb: (() => void) | null = null

export const hostUp = () => Date.now() - hostSeen < 10000

/** The doors this building actually has. Null until the host has been heard,
 *  which is honest: a door offered before the building answers is a guess. */
export const buildingRoles = (): Role[] | null => hostStaff

/** The building's rooms, for the door's "which doctor" question. Empty until
 *  the host has been heard. */
export const buildingDocs = (): { id: string; nameEn: string; nameSd: string; room: string }[] =>
  hostDocs ?? []

export function mirrorSubscribe(cb: {
  state: (s: WireState) => void
  rx?: (r: WireRx) => void
  up?: (up: boolean) => void
  /** an intent the host refused or lost — the screen says so, never swallows it */
  err?: (why: string) => void
  /** the host restarted and forgot this sitting: back to the door, visibly */
  expired?: () => void
}): void {
  stateCb = cb.state
  rxCb = cb.rx ?? null
  upCb = cb.up ?? null
  errCb = cb.err ?? null
  expiredCb = cb.expired ?? null
}

function startMirror(): void {
  try { sid = sessionStorage.getItem('nuskho.mirrorSid') ?? '' } catch { sid = '' }
  // The counter taps Coming on his phone and the doctor's bell stops glowing in
  // the room. The host decides whether a phone is allowed to say a given thing,
  // so this end sends and does not judge.
  setRelay(s => { if (sid && hostId) send({ t: 'say', to: hostId, sid, s }) })
  listeners.add(m => {
    /**
     * THE MIRROR PINS ITS HOST. The first machine heard claiming to be the
     * record holder is the record holder for this sitting, and every message
     * that only a host may send — state, medicine lines, replies — is dropped
     * unless it comes from that pinned sender. Without this, any device
     * inside the wifi could shout "I am the host" and the next sign-in would
     * hand it a PIN. The pin only moves when the real host has been silent
     * long enough to be honestly called off (a reboot), because a host that
     * is speaking cannot be impersonated, only raced — and this closes the
     * race for every phone that has ever heard the true one.
     */
    if (m.t === 'host') {
      if (hostId && m.from !== hostId && Date.now() - hostSeen < 15000) return
      const was = hostUp()
      if (hostId !== m.from) resumedThisSocket = false
      hostId = m.from ?? 0
      hostSeen = Date.now()
      if (Array.isArray(m.staff)) hostStaff = (m.staff as string[]).filter(
        r => (MIRROR_ROLES as string[]).includes(r)) as Role[]
      if (Array.isArray(m.docs)) hostDocs = m.docs as typeof hostDocs
      if (!was && upCb) upCb(true)
      // a fresh socket after a drop: pick the old sitting back up, once
      if (sid && !resumedThisSocket) { resumedThisSocket = true; send({ t: 'resume', to: hostId, sid }) }
      return
    }
    if (hostId && m.from !== hostId) return   // only the pinned host is heard
    if (m.t === 'state' && stateCb) stateCb(m.s as WireState)
    if (m.t === 'rx' && rxCb) rxCb(m.r as WireRx)
    // A chime from the clinic machine. It is already filtered by role there,
    // and it is dropped here unless it came from the pinned host, so a phone in
    // the waiting room cannot ring every other phone in the building.
    if (m.t === 'say' && m.s) deliverFromWire(m.s as Signal)
    if ((m.t === 'done' || m.t === 'authok' || m.t === 'authno') && typeof m.req === 'number') {
      pending.get(m.req)?.(m); pending.delete(m.req)
    }
  })
  setInterval(() => { if (upCb && !hostUp()) upCb(false) }, 3000)
}

function ask(m: Record<string, unknown>, timeoutMs = 8000): Promise<Msg> {
  // Nothing leaves this phone addressed to nobody. Until the clinic machine
  // has been heard there is no one to ask, and a sign-in sent anyway would be
  // a PIN on the wire with no recipient.
  if (!hostId) return Promise.resolve({ t: 'done', ok: false, why: 'The clinic machine did not answer. Is it on?' })
  const req = ++reqN
  return new Promise(res => {
    pending.set(req, res)
    send({ ...m, to: hostId, req })
    setTimeout(() => {
      if (pending.has(req)) {
        pending.delete(req)
        res({ t: 'done', ok: false, why: 'The clinic machine did not answer. Is it on?' })
      }
    }, timeoutMs)
  })
}

export async function mirrorAuth(role: Role, pin: string, doctorId?: string): Promise<AuthResult> {
  const r = await ask({ t: 'auth', role, pin, doctorId })
  if (r.t === 'authok') {
    sid = String(r.sid)
    lastAuth = { role, pin, doctorId }
    resumedThisSocket = true
    try { sessionStorage.setItem('nuskho.mirrorSid', sid) } catch { /* memory is enough */ }
    return { ok: true, role: r.role as Role, doctorId: r.doctorId ? String(r.doctorId) : undefined }
  }
  return { ok: false, why: String(r.why ?? 'That is not right. Try again.') }
}

export function mirrorSignOut(): void {
  if (sid && hostId) send({ t: 'bye', to: hostId, sid })
  sid = ''; lastAuth = null
  try { sessionStorage.removeItem('nuskho.mirrorSid') } catch { /* ignore */ }
}

export async function intent(kind: IntentKind, p: Record<string, unknown>): Promise<Msg> {
  const r = await ask({ t: 'intent', kind, p, sid })
  // a host restart forgot the sitting: sign in again with what we know,
  // or — after a page reload lost the PIN from memory — go back to the door
  // VISIBLY instead of showing buttons that silently do nothing
  if (r.ok === false && r.code === 'expired') {
    if (lastAuth) {
      const again = await mirrorAuth(lastAuth.role, lastAuth.pin, lastAuth.doctorId)
      if (again.ok) {
        const r2 = await ask({ t: 'intent', kind, p, sid })
        if (r2.ok === false && errCb) errCb(String(r2.why ?? 'That did not go through.'))
        return r2
      }
    }
    mirrorSignOut()
    if (expiredCb) expiredCb()
    return r
  }
  if (r.ok === false && errCb) errCb(String(r.why ?? 'That did not go through.'))
  return r
}

/* ------------------------------------------------------------------- the host */

type Sitting = {
  role: Role; fromId: number; at: number
  /** which room, when the role is doctor: set at sign-in, checked on every
   *  clinical ask. A doctor sitting without a room can open nothing. */
  doctorId?: string
}

const sittings = new Map<string, Sitting>()   // sid -> who

function newSid(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)))
    .map(b => b.toString(16).padStart(2, '0')).join('')
}

async function buildState(): Promise<WireState> {
  const visits = await todaysVisits()
  const pts = await db.patients.bulkGet(visits.map(v => v.patientId))
  const sums = await daySummary(visits)
  return {
    visits: visits.map((v, i) => ({
      id: v.id, token: v.token, status: v.status, urgent: v.urgent,
      name: pts[i]?.name ?? '—', code: pts[i] ? patientCode(pts[i]!.num) : '',
      createdAt: v.createdAt, doctorId: v.doctorId,
      printedAt: v.printedAt, dispensedAt: v.dispensedAt,
      fee: v.fee ? {
        amount: v.fee.amount, state: v.fee.state, refund: v.fee.refund,
        refundNote: v.fee.refundNote, refundedAt: v.fee.refundedAt,
      } : undefined,
      hasVitals: !!v.vitals && Object.keys(v.vitals).length > 0,
      linesN: v.lines.length,
      tests: chargesFor(v.vitals, INSTANT).map(c => ({ key: c.key, en: c.en, amount: c.amount })),
      testsPaid: !!v.testsPaidAt,
    })),
    fees: chargesFee(),
    doctors: activeDoctors().map(d => ({
      id: d.id, nameEn: d.nameEn, nameSd: d.nameSd, room: d.room, fee: d.fee,
      sitting: isSitting(d.id),
    })),
    multi: multiRoom(),
    store: storeKind(),
    sums: {
      total: sums.total, printed: sums.printed, waiting: sums.waiting,
      collected: sums.collected, toRefund: sums.toRefund, due: sums.due,
    },
  }
}

/** Medicine lines, PRINTED slips only, exactly what the paper says. */
async function buildRx(): Promise<WireRx> {
  const visits = (await todaysVisits()).filter(v => v.printedAt && v.lines.length > 0)
  return visits.map(v => ({
    visitId: v.id,
    lines: v.lines.map(l => {
      const c = course(l)
      return {
        brand: l.snap?.brand ?? '?', strength: l.snap?.strength ?? '',
        n: c.n, unit: c.unit, days: l.sos ? 0 : l.days, given: l.given,
      }
    }),
  }))
}

/**
 * Each role receives ITS OWN cut of the day, decided here, once, before the
 * wire — the mirror never gets to choose what it holds. The pharmacy screen
 * needs no fees and no vitals flag, so its phones never receive them; the
 * counter and the clinic admin have no business with a medicine count or a
 * vitals flag, so theirs are stripped; the doctor's private refund note goes
 * only to the money roles that will read it out at the counter. The rule for
 * every field is the one from the paper world: it crosses only to a desk that
 * would already have it on paper.
 */
function shapeFor(role: Role, s: WireState): WireState {
  const money = can('money', role)
  /**
   * `ops` IS a money permission, and forgetting that made the clinic admin's
   * phone useless.
   *
   * The building's day — tokens, printed, waiting, and the cash exactly as the
   * desk counted it — is precisely what `ops` grants, and the same screen shows
   * all of it on the clinic machine. On a phone every one of those numbers came
   * through as zero, because this line asked for `money`, which a clinic admin
   * does not hold and is not supposed to. So the one role whose entire job is
   * the day's figures was handed a page of zeroes.
   *
   * The doctor's private refund NOTE stays behind `money` below. That is not an
   * ops figure, it is a sentence he wrote about one patient.
   */
  const ops = can('ops', role)
  const history = can('history', role)
  const dispense = can('dispense', role)
  /**
   * A SHOP RENTING SPACE IS NEVER SENT THE DAY. See store.ts.
   *
   * Not hidden on its screen: never sent to its phone. A rented store's device
   * asks for one slip by the number on the paper in front of it and receives
   * exactly that. The list of who attended this clinic tonight, which is the
   * thing actually worth protecting, does not leave this machine.
   *
   * Only a dispense-ONLY role is cut off. A compounder or a counter clerk who
   * also hands medicines out still holds `queue`, and the queue is his job.
   */
  const shopOnly = dispense && !can('queue', role)
  const cut = shopOnly && !storeSeesTheDay()
  /**
   * THE CLINIC'S OWN COUNTER GETS THE SLIPS, NOT THE WAITING ROOM.
   *
   * Its screen lists printed slips that have medicines on them and nothing
   * else (MOurCounter in Mirror.tsx), yet every token of the evening was being
   * sent to it, including patients who were only waiting or who left without a
   * prescription. It now receives the rows it draws. It never draws a fee
   * either, so the rooms reach it, and the rented shop, with the fee blank.
   */
  const counterOnly = shopOnly && !money
  /**
   * FIGURES ONLY MEANS NO NAMES.
   *
   * The clinic admin's phone says "Figures only" and draws counts and money by
   * room (MOps). It needs each row's room, fee and printed stamp to add those
   * up. It never draws who the patient is, so who the patient is does not
   * leave this machine. A doctor who owns the building holds the queue as
   * well, and his rows are untouched.
   */
  const figuresOnly = ops && !can('queue', role)
  return {
    ...s,
    doctors: counterOnly ? s.doctors.map(d => ({ ...d, fee: 0 })) : s.doctors,
    visits: cut ? [] : s.visits
      .filter(v => !counterOnly || (!!v.printedAt && v.linesN > 0))
      .map(v => ({
      ...v,
      ...(figuresOnly ? { name: '', code: '' } : {}),
      fee: dispense && !money ? undefined
        : v.fee ? { ...v.fee, refundNote: money ? v.fee.refundNote : undefined } : undefined,
      hasVitals: history ? v.hasVitals : false,
      linesN: history || dispense ? v.linesN : 0,
      // a reading is clinical and a charge for it is this role's job or not
      tests: can('tests', role) ? v.tests : undefined,
      testsPaid: can('tests', role) ? v.testsPaid : undefined,
    })),
    // The evening's cash went to every phone on the wire, pharmacy included.
    // It is the money roles' number and the building's, and nobody else's.
    sums: money || ops ? s.sums : { total: 0, printed: 0, waiting: 0, collected: 0, toRefund: 0, due: 0 },
  }
}

let pushQueued = false
async function pushState(): Promise<void> {
  if (pushQueued) return
  pushQueued = true
  setTimeout(async () => {
    pushQueued = false
    if (!sittings.size) return
    const s = await buildState()
    // A rented store is never pushed the day's medicine lines at all; it asks
    // for one slip at a time (intent 'openSlip'). A clinic's own counter, and
    // any role that already holds the queue, is pushed them as before.
    const rxHolders = [...sittings.values()].filter(x =>
      can('dispense', x.role) && (storeSeesTheDay() || can('queue', x.role)))
    const rx = rxHolders.length ? await buildRx() : null
    for (const [, sit] of sittings) {
      if (sit.fromId < 0) continue   // waiting to resume after a hub restart
      send({ t: 'state', to: sit.fromId, s: shapeFor(sit.role, s) })
      const mayHoldTheDay = storeSeesTheDay() || can('queue', sit.role)
      if (rx && can('dispense', sit.role) && mayHoldTheDay) send({ t: 'rx', to: sit.fromId, r: rx })
    }
  }, 120)
}

/** A wire string is untrusted: cut to size, or a 1 MB "name" ends up in the
 *  database, in every push, and on a thermal receipt. */
const clip = (v: unknown, n: number): string => String(v ?? '').slice(0, n).trim()

/** The one place a mirror's asked-for change becomes a record: the same
 *  functions the solo product calls, on the one database that exists. */
async function applyIntent(
  kind: IntentKind, p: Record<string, unknown>, sit?: Sitting,
): Promise<Record<string, unknown>> {
  if (kind === 'addPatient' || kind === 'openByCode') {
    let patientId: string
    if (kind === 'openByCode') {
      const found = await findByCode(clip(p.code, 13))
      if (!found) return { ok: false, why: 'No patient with that number. Add as new.' }
      patientId = found.id
    } else {
      const name = cleanName(p.name)
      if (!name) return { ok: false, why: 'A name is needed.' }
      patientId = uid()
      await db.patients.add({
        id: patientId, num: await nextPatientNum(), name,
        phone: cleanPhone(p.phone) || undefined,
        age: cleanAge(p.age) || undefined,
        sex: cleanSex(p.sex),
        city: cleanCity(p.city) || undefined,
        createdAt: Date.now(),
      })
    }
    // a doctor this building does not have cannot be issued a token for
    const wantDoc = p.doctorId ? String(p.doctorId) : undefined
    const doctorId = wantDoc && activeDoctors().some(d => d.id === wantDoc) ? wantDoc : undefined
    if (wantDoc && !doctorId) return { ok: false, why: 'That room is not in this building.' }
    const token = await nextToken(doctorId)
    /* THE RECORD HOLDER DECIDES WHETHER THERE IS A FEE, NOT THE PHONE.
       A clinic that does not charge writes no fee at all, whatever a device at
       the door sends: the setting is the clinic's and it is held here. */
    const amount = Math.min(100000, Math.max(0, Math.round(+(p.amount ?? 0) || 0)))
    const state = (['paid', 'due', 'waived'].includes(String(p.feeState)) ? p.feeState : 'paid') as FeeState
    const fee = chargesFee()
      ? { amount: state === 'waived' ? 0 : amount, state: (amount === 0 ? 'waived' : state) as FeeState, at: Date.now() }
      : undefined
    const vid = uid()
    await db.visits.add({
      id: vid, patientId, token, status: 'waiting', createdAt: Date.now(),
      lines: [], tests: [], advice: [],
      ...(fee ? { fee } : { noFee: true }),
      urgent: p.urgent === true || undefined, doctorId,
    })
    const pt = await db.patients.get(patientId)
    const d = doctorById(doctorId)
    const slip = pt ? {
      token, patientName: pt.name, patientCode: patientCode(pt.num),
      ...(fee ? {
        fee: fee.amount,
        feeState: (fee.state === 'due' ? 'due' : fee.state === 'waived' ? 'waived' : 'paid') as 'paid' | 'waived' | 'due',
      } : {}),
      at: Date.now(),
      doctorEn: d?.nameEn, doctorSd: d?.nameSd, degreesEn: d?.degreesEn, room: d?.room,
    } : null
    if (pt) {
      signal(p.urgent === true
        ? { kind: 'urgent', token, name: pt.name }
        : { kind: 'patient', token, name: pt.name })
    }
    // The receipt comes out wherever there is a roll of paper: this machine's
    // thermal if the phone asked for that, or back on the asking device if it
    // is a desk PC with its own printer. Never both.
    if (slip && p.wantHostPrint === true && paper().token) printToken(slip)
    return { ok: true, token, slip }
  }

  const vid = String(p.visitId ?? '')
  const v = vid ? await db.visits.get(vid) : undefined

  if (kind === 'reprint') {
    if (!v) return { ok: false, why: 'That token is gone.' }
    const pt = await db.patients.get(v.patientId)
    if (!pt) return { ok: false, why: 'That token is gone.' }
    const d = doctorById(visitDoctorId(v.doctorId))
    const slip = {
      token: v.token, patientName: pt.name, patientCode: patientCode(pt.num),
      ...(v.fee ? {
        fee: v.fee.amount,
        feeState: (v.fee.state === 'due' ? 'due' : v.fee.state === 'waived' ? 'waived' : 'paid') as 'paid' | 'waived' | 'due',
      } : {}),
      at: v.fee?.at ?? v.createdAt,
      doctorEn: d?.nameEn, doctorSd: d?.nameSd, degreesEn: d?.degreesEn, room: d?.room,
    }
    if (p.wantHostPrint === true && paper().token) printToken(slip)
    return { ok: true, slip }
  }
  /**
   * ONE SLIP, BY THE NUMBER ON THE PAPER.
   *
   * How a rented medical store works: the patient puts his prescription on the
   * counter, the shop scans the square or types the number, and gets back that
   * prescription's lines and nothing else. There is no way to ask for the next
   * one, the previous one, or a person.
   */
  if (kind === 'openSlip') {
    // a store scans a few slips a minute; sixty misses in a row is a walk
    // through the day's numbers, and it waits
    const gate = knock('slip:' + (sit?.fromId ?? '?'), 60, 60_000)
    if (gate) return { ok: false, why: gate }
    const pt = await findByCode(clip(p.code, 13))
    if (!pt) return { ok: false, why: 'That number is not on any slip from today.' }
    knockClear('slip:' + (sit?.fromId ?? '?'))
    /* AND A CEILING ON THE HITS, NOT ONLY ON THE MISSES.
       The throttle above stops a walk through the numbering, because a walk is
       mostly misses. It does nothing about a device that already knows the
       codes, so there is a second ceiling on how many DIFFERENT patients one
       device may open in an hour. Looking the same slip up again, which is
       what ticking medicines off does, costs nothing.

       THE NUMBER IS 250, AND THE FIRST TRY AT IT WAS 40, WHICH WOULD HAVE
       STOPPED THE PHARMACY AT HALF PAST EIGHT. This app is built for 140
       patients an evening; a busy hour of that is well over forty, and a
       counter refused mid-evening with patients queueing holding printed
       slips is a far worse failure than the one being guarded against. 250 an
       hour is beyond any real counter and still nowhere near a walk through
       ten thousand numbers, which the miss throttle above is what actually
       stops. A limit that fires on honest work is not a security measure, it
       is an outage. */
    const seenKey = 'slipseen:' + (sit?.fromId ?? '?')
    const seen = distinct.get(seenKey) ?? { ids: new Set<string>(), at: Date.now() }
    if (Date.now() - seen.at > 3600_000) { seen.ids.clear(); seen.at = Date.now() }
    if (!seen.ids.has(pt.id) && seen.ids.size >= 250) {
      distinct.set(seenKey, seen)
      return { ok: false, why: 'That is a lot of different slips in one hour. Wait a while, or ask the clinic desk.' }
    }
    seen.ids.add(pt.id)
    distinct.set(seenKey, seen)
    const today = await todaysVisits()
    const mine = today
      .filter(x => x.patientId === pt.id && x.printedAt && x.lines.length > 0)
      .sort((a, b) => (b.printedAt ?? 0) - (a.printedAt ?? 0))
    if (!mine.length) return { ok: false, why: 'Nothing was printed for that number today.' }
    const slip = mine[0]
    return {
      ok: true,
      slip: {
        id: slip.id, token: slip.token, name: pt.name, code: patientCode(pt.num),
        printedAt: slip.printedAt, dispensedAt: slip.dispensedAt,
        lines: slip.lines.map(l => {
          const c = course(l)
          return {
            brand: l.snap?.brand ?? '?', strength: l.snap?.strength ?? '',
            n: c.n, unit: c.unit, days: l.sos ? 0 : l.days, given: l.given,
          }
        }),
      },
    }
  }
  if (kind === 'closeVisit') {
    if (!v || v.printedAt) return { ok: false, why: 'That one cannot be closed.' }
    const s = String(p.status)
    if (!['seen', 'left', 'cancelled', 'referred'].includes(s)) return { ok: false, why: 'Not an ending.' }
    // canBecome is the rule; this reports it rather than failing silently
    if (!await closeVisit(vid, s as VisitStatus)) {
      return { ok: false, why: 'That token has already been prescribed for. It cannot be closed as something else.' }
    }
    return { ok: true }
  }
  if (kind === 'setVitals') {
    if (!v) return { ok: false, why: 'That token is gone.' }
    // MERGED, never replaced: two phones each typing one number must end with
    // both numbers on the record, not with the later phone erasing the first.
    // Values are strings, short, and at most a handful — anything else off
    // the wire would crash the slip renderer and make PRINT fail for ever.
    const raw = (p.vitals && typeof p.vitals === 'object' && !Array.isArray(p.vitals))
      ? p.vitals as Record<string, unknown> : {}
    // Read and written in one transaction, from the LIVE row: the copy read
    // at the top of this function may be older than a reading the desk or the
    // doctor typed at the clinic machine a moment ago, and writing the whole
    // map back from it would erase theirs.
    return db.transaction('rw', db.visits, async () => {
      const live = await db.visits.get(vid)
      if (!live) return { ok: false, why: 'That token is gone.' }
      // Never after print: the paper is out of the door with the readings it
      // had. And only while the token is waiting, which is the only time the
      // desk or a phone offers the boxes at all.
      if (live.printedAt) return { ok: false, why: 'That slip is printed.' }
      if (live.status !== 'waiting') return { ok: false, why: 'That token is not waiting any more.' }
      const merged: Record<string, string> = { ...(live.vitals ?? {}) }
      let n = 0
      for (const [k, val] of Object.entries(raw)) {
        if (++n > 12) break
        const key = String(k).slice(0, 16)
        // only a reading this app defines, see data/vitals.ts
        if (!knownVital(key)) continue
        const s = typeof val === 'string' ? val.slice(0, 24).trim() : ''
        if (s) merged[key] = s
        else delete merged[key]
      }
      await db.visits.update(vid, { vitals: merged })
      return { ok: true }
    })
  }
  /* CORRECTING A PATIENT FROM A PHONE AT THE DOOR.
     The phone sends a token, never a patient id: a mirror is not allowed to
     name a record it was never given, and the queue is the only set of
     patients it has been shown. The record holder turns that token into the
     patient itself, re-reads him, applies the same rules the desk applies, and
     writes once. The phone learns nothing it did not already have on screen. */
  /* WHO IS ALREADY HERE UNDER THIS PHONE. A short list of name, number and
     age, capped at eight — the size of a family, not of a search. The phone
     then opens the one it picks with openByCode, the intent it already has,
     so no new way of opening a record was added to the wire. Nothing is
     returned that the queue does not already show this role. */
  if (kind === 'household') {
    const ps = await findByPhone(clip(p.phone, 20))
    return {
      ok: true,
      people: ps.slice(0, 8).map(x => ({
        code: patientCode(x.num), name: x.name, age: x.age, sex: x.sex, city: x.city,
      })),
    }
  }
  if (kind === 'fixPatient') {
    if (!v) return { ok: false, why: 'That token is gone.' }
    // clipped before the rules see them, like every other wire value
    const patch: PatientPatch = cleanPatch({
      name: p.name === undefined ? undefined : String(p.name),
      age: p.age === undefined ? undefined : String(p.age),
      sex: p.sex === undefined ? undefined : (String(p.sex) as 'M' | 'F' | ''),
      phone: p.phone === undefined ? undefined : String(p.phone),
      city: p.city === undefined ? undefined : String(p.city),
    })
    // The desk's own function: it re-reads the patient inside a transaction,
    // applies the same rules and writes once, so a correction from a phone and
    // one typed at the clinic machine cannot overwrite each other.
    const no = await correctPatient(v.patientId, patch, ROLE_NAME[sit?.role ?? 'counter'] ?? 'a phone')
    if (no) return { ok: false, why: no }
    return { ok: true }
  }
  if (kind === 'markTestsPaid') {
    if (!v) return { ok: false, why: 'That token is gone.' }
    const owed = chargeTotal(chargesFor(v.vitals, INSTANT))
    if (owed <= 0) return { ok: false, why: 'Nothing is owed for a test on this one.' }
    if (v.testsPaidAt) return { ok: false, why: 'That was already taken.' }
    await markTestsPaid(vid)
    return { ok: true }
  }
  if (kind === 'markRefunded') {
    if (!v) return { ok: false, why: 'That token is gone.' }
    // the sibling markTestsPaid checks something is owed; so does this one,
    // or a counter phone could stamp "handed back" on money never owed
    if (!owedRefund(v)) return { ok: false, why: v.fee?.refundedAt ? 'That was already handed back.' : 'Nothing is owed back on this one.' }
    // no chime: the 'refund' signal announces money OWED, and this is the
    // moment it stopped being owed
    await markRefunded(vid)
    return { ok: true }
  }
  if (kind === 'setGiven' || kind === 'giveAll' || kind === 'reopen') {
    if (!v || !v.printedAt) return { ok: false, why: 'Only a printed slip can be given.' }
    if (kind === 'reopen') {
      await db.visits.update(vid, { dispensedAt: undefined })
      return { ok: true }
    }
    // A tick writes the whole line list back, so it starts from the LIVE one,
    // inside a transaction, exactly as the clinic's own counter screen does
    // (Pharmacy.tsx). The doctor may amend a printed slip at the clinic
    // machine, and a list rebuilt from an older copy would undo his amendment.
    if (kind === 'giveAll') {
      return db.transaction('rw', db.visits, async () => {
        const live = await db.visits.get(vid)
        if (!live || !live.printedAt) return { ok: false, why: 'Only a printed slip can be given.' }
        const lines = live.lines.map(l => l.given !== undefined ? l : { ...l, given: course(l).n })
        await db.visits.update(vid, { lines, dispensedAt: Date.now() })
        return { ok: true }
      })
    }
    return db.transaction('rw', db.visits, async () => {
      const live = await db.visits.get(vid)
      if (!live || !live.printedAt) return { ok: false, why: 'Only a printed slip can be given.' }
      const i = +(p.index ?? -1)
      if (!(i >= 0 && i < live.lines.length)) return { ok: false, why: 'No such line.' }
      const given = p.given === null || p.given === undefined ? undefined
        : Math.max(0, Math.min(course(live.lines[i]).n || 9999, +(p.given as number) || 0))
      const lines: typeof live.lines = live.lines.map((l, k) => {
        if (k !== i) return l
        const { given: _g, ...rest } = l
        return given === undefined ? rest : { ...rest, given }
      })
      const all = lines.every(l => l.given !== undefined)
      await db.visits.update(vid, { lines, dispensedAt: all ? (live.dispensedAt ?? Date.now()) : undefined })
      return { ok: true }
    })
  }
  if (kind === 'setSitting') {
    // the same rule addPatient applies to a room: it has to be one this
    // building has
    const did = String(p.doctorId ?? '')
    if (!activeDoctors().some(d => d.id === did)) return { ok: false, why: 'That room is not in this building.' }
    setSitting(did, p.sitting === true)
    return { ok: true }
  }

  /* ----------------------------------------- the second doctor's own screen
   *
   * Four rules, enforced here and nowhere later:
   *
   * ROOM. Every clinical ask answers only for the room on the sitting.
   * Another room's patient answers "another room's", whether it exists or
   * not, so the wire cannot be used to enumerate the day.
   *
   * ONE WRITER. The mirror sends what the doctor decided; this machine turns
   * it into the record with the same functions the solo screen uses. A line
   * arriving with a snapshot is stripped of it: freezing is the record
   * holder's act, at print time, from ITS OWN medicine list.
   *
   * LOCKED IS LOCKED. A printed prescription refuses saveRx the same way the
   * host screen locks after printing. Amending stays at the clinic machine.
   *
   * UNTRUSTED NUMBERS. Doses clamp to half steps within [0, 20], days to
   * [1, 365], strings to sane lengths, the line count to 30 — the same
   * clip-everything stance as every other intent, because a wire value is a
   * wire value whoever signed the sitting.
   */
  const room = sit?.doctorId
  const mineToo = (vv: { doctorId?: string }) => !!room && visitDoctorId(vv.doctorId) === room

  if (kind === 'myMeds') {
    const ds = await doctorDrugs(formulary)
    const meds: WireMed[] = ds.map(d => ({
      id: d.id, brand: d.brand, strength: d.strength, generic: d.generic,
      form: d.form, route: d.route,
    }))
    return { ok: true, meds }
  }

  if (kind === 'takeMed') {
    const brand = clip(p.brand, 60), strength = clip(p.strength, 40), form = clip(p.form, 10)
    const e = dictionary.find(x => x.brand === brand && x.strength === strength && x.form === form)
    if (!e) return { ok: false, why: 'That one is not on this machine\u2019s shelf. Add it at the clinic machine.' }
    // the same near-duplicate rule as takeFromDictionary: his existing row
    // wins, spelled the way he writes it
    const key = (b: string, st: string) => (b + ' ' + st).toLowerCase().replace(/[^a-z0-9]/g, '')
    const ds = await doctorDrugs(formulary)
    const already = ds.find(d => key(d.brand, d.strength) === key(e.brand, e.strength))
    if (already) {
      return { ok: true, id: already.id, med: {
        id: already.id, brand: already.brand, strength: already.strength,
        generic: already.generic, form: already.form, route: already.route,
      } satisfies WireMed }
    }
    const d = drugFromShelf(e, 'own_' + uid())
    await db.drugs.add(d)
    return { ok: true, id: d.id, med: {
      id: d.id, brand: d.brand, strength: d.strength, generic: d.generic,
      form: d.form, route: d.route,
    } satisfies WireMed }
  }

  if (kind === 'openVisit') {
    if (!v || !mineToo(v)) return { ok: false, why: 'That patient is another room\u2019s.' }
    const pt = await db.patients.get(v.patientId)
    if (!pt) return { ok: false, why: 'That token is gone.' }
    const prev = await lastVisit(pt.id, v.id)
    const his = await db.visits.where('patientId').equals(pt.id).toArray()
    const o: WireOpenVisit = {
      id: v.id, token: v.token, status: v.status, urgent: v.urgent, printedAt: v.printedAt,
      patient: { name: pt.name, age: pt.age, sex: pt.sex, code: patientCode(pt.num), alert: pt.alert },
      printedForPatient: printedCount(his),
      diagnoses: dxList(v), pregnant: v.pregnant, vitals: v.vitals,
      lines: v.lines, tests: v.tests, advice: v.advice, nextVisit: v.nextVisit,
      prev: prev ? {
        at: prev.createdAt, diagnosis: dxText(prev) || undefined,
        brands: prev.lines.map(l => l.snap?.brand ?? '').filter(Boolean),
      } : null,
    }
    return { ok: true, v: o }
  }

  if (kind === 'saveRx') {
    if (!v || !mineToo(v)) return { ok: false, why: 'That patient is another room\u2019s.' }
    if (v.printedAt) return { ok: false, why: 'Printed already. Amend it at the clinic machine.' }
    const ds = await doctorDrugs(formulary)
    const dmap = Object.fromEntries(ds.map(d => [d.id, d]))
    const half = (x: unknown) => Math.min(20, Math.max(0, Math.round((Number(x) || 0) * 2) / 2))
    const raw = Array.isArray(p.lines) ? (p.lines as Record<string, unknown>[]).slice(0, 30) : []
    const lines: RxLine[] = []
    for (const rl of raw) {
      const drugId = clip(rl.drugId, 48)
      if (!dmap[drugId]) {
        return { ok: false, why: 'A medicine on this prescription is not on the clinic list any more. Take that line off and pick it again.' }
      }
      const dd = (rl.dose && typeof rl.dose === 'object' ? rl.dose : {}) as Record<string, unknown>
      const dose: RxLine['dose'] = { m: half(dd.m), d: half(dd.d), n: half(dd.n) }
      const e2 = half(dd.e)
      if (e2) dose.e = e2
      const line: RxLine = {
        drugId, dose,
        // all three legal values cross the wire: 'any' is the doctor saying
        // "no food instruction", and collapsing it to 'after' printed
        // "after food" on lines he had deliberately left without one
        meal: rl.meal === 'before' ? 'before' : rl.meal === 'any' ? 'any' : 'after',
        // the same ceiling the host screen has: a course is at most 30 days
        days: Math.min(30, Math.max(1, Math.round(Number(rl.days) || 0) || 1)),
      }
      const note = clip(rl.note, 160)
      if (note) line.note = note
      if (rl.side === 'R' || rl.side === 'L') line.side = rl.side
      // SOS crosses the wire too. Same clamping rule as the doses: a phone is
      // untrusted, so the reason is clipped and the numbers are bounded before
      // the record holder writes them.
      if (rl.sos === true) {
        line.sos = true
        const sr = (rl.sosReason && typeof rl.sosReason === 'object') ? rl.sosReason as Record<string, unknown> : null
        // THE REASON IS LOOKED UP HERE, NEVER TAKEN FROM THE PHONE. The wire
        // says which reason by its English; the Sindhi that is frozen and
        // printed is this machine's own reviewed wording. A reason this
        // machine does not have is left off, and the line then refuses to
        // print until one is picked, the same as a line with no reason.
        const reason = sr ? hostSosReason(sr.en) : undefined
        if (reason) line.sosReason = reason
        const sup = Math.round(Number(rl.supply) || 0)
        if (sup > 0) line.supply = Math.min(1000, sup)
        // a cap of 0 a day is not a cap, it is a typo
        const mx = Math.round(Number(rl.sosMax) || 0)
        if (mx > 0) line.sosMax = Math.min(99, mx)
      }
      lines.push(line)
    }
    const list = (x: unknown, n: number, len: number) =>
      Array.isArray(x) ? x.slice(0, n).map(t => clip(t, len)).filter(Boolean) : []
    // The medicine list was loaded above, before this opens: a transaction
    // over visits dies if anything outside visits is awaited inside it. The
    // row is read again here because the print may have landed while that
    // list was loading, and a printed slip must not have its lines rewritten.
    return db.transaction('rw', db.visits, async () => {
      const live = await db.visits.get(vid)
      if (!live || !mineToo(live)) return { ok: false, why: 'That patient is another room\u2019s.' }
      if (live.printedAt) return { ok: false, why: 'Printed already. Amend it at the clinic machine.' }
      await db.visits.update(vid, {
        lines,
        /* The phone sends a list; cleanDx trims it, de-duplicates it and caps
           it at MAX_DX, and dxPatch clears the old single field in the same
           write so the two can never disagree. A wire value is a wire value,
           so it goes through the same cleaner the room uses. */
        ...dxPatch(list(p.diagnoses, 8, 60)),
        /* TESTS AND ADVICE CARRY SINDHI, SO THEY ARE MATCHED, NOT CLIPPED.
           Each is kept only if it is, whole string for whole string, what
           this machine would have built from its own reviewed lists. A phone
           on an old cached build cannot put last month's wording on tonight's
           paper. See wirepure.ts. */
        tests: hostTests(p.tests),
        advice: hostAdvice(p.advice),
        nextVisit: clip(p.nextVisit, 60) || undefined,
      })
      return { ok: true }
    })
  }

  /* One reading, removed. Never set, never merged: the only thing this can do
     is take a number off a visit, which is the one action a stranded doctor
     needs and the one that cannot invent a measurement. */
  if (kind === 'clearVital') {
    if (!v || !mineToo(v)) return { ok: false, why: 'That patient is another room\u2019s.' }
    const key = clip(p.key, 16)
    // from the live row, in one transaction: the compounder may be adding
    // another reading to this same visit from the door at this moment
    return db.transaction('rw', db.visits, async () => {
      const live = await db.visits.get(vid)
      if (!live || !mineToo(live)) return { ok: false, why: 'That patient is another room\u2019s.' }
      if (live.printedAt) return { ok: false, why: 'That slip is printed.' }
      const vs = { ...(live.vitals ?? {}) }
      if (!(key in vs)) return { ok: false, why: 'That box is already empty.' }
      delete vs[key]
      await db.visits.update(vid, { vitals: vs })
      return { ok: true }
    })
  }
  /* THE CARE LINE: what this patient reacts to, and whether she is pregnant.
     The app attaches no rule to either — see clinical-decisions-needed.md — it
     carries what a person wrote to the people who need to read it. The alert
     belongs to the patient and outlives the token; the pregnancy belongs to
     this visit and does not. */
  if (kind === 'setCare') {
    if (!v || !mineToo(v)) return { ok: false, why: 'That patient is another room\u2019s.' }
    if (v.printedAt) return { ok: false, why: 'That slip is printed. Amend it at the clinic machine.' }
    if (p.pregnant !== undefined) await db.visits.update(vid, { pregnant: p.pregnant === true })
    if (p.alert !== undefined) {
      await db.patients.update(v.patientId, { alert: clip(p.alert, 120) || undefined })
    }
    return { ok: true }
  }
  if (kind === 'printRx') {
    if (!v || !mineToo(v)) return { ok: false, why: 'That patient is another room\u2019s.' }
    const pt = await db.patients.get(v.patientId)
    if (!pt) return { ok: false, why: 'That token is gone.' }
    const ds = await doctorDrugs(formulary)
    const dmap = Object.fromEntries(ds.map(d => [d.id, d]))
    // The patient and the medicine list are loaded above, before this opens:
    // a transaction over visits dies if another table is awaited inside it.
    // Everything from here is judged and frozen from the LIVE row, because
    // the copy read at the top may be older than the last line the doctor's
    // own save wrote, and a slip frozen from it would print without it.
    const out = await db.transaction('rw', db.visits, async () => {
      const live = await db.visits.get(vid)
      if (!live || !mineToo(live)) return { ok: false, why: 'That patient is another room\u2019s.' }
      // Same paper again: nothing re-stamped, no second chime, and the stored
      // snapshots carry the words, so a medicine renamed since still prints as
      // it printed the first time.
      if (live.printedAt) return { ok: true, slip: slipDataFor(live, pt, dmap), again: true }
      if (!live.lines.length) return { ok: false, why: 'Nothing is prescribed yet.' }
      const noDoctor = slipDoctorMissing(live)
      if (noDoctor) return { ok: false, why: noDoctor }
      const badVital = vitalsBlocker(live)
      if (badVital) return { ok: false, why: badVital }
      const ready = linesReady(live.lines, dmap)
      if (ready.bad >= 0) return { ok: false, why: 'Line ' + (ready.bad + 1) + ' has no dose yet.' }
      if (ready.nameless >= 0) {
        return { ok: false, why: 'Line ' + (ready.nameless + 1) + ' has no medicine name. Take it off and pick it again.' }
      }
      // freeze and stamp in one write, so no reload can ever see a printed
      // visit whose lines are not frozen
      const lines = freezeLines(live.lines, dmap)
      // the patient is frozen with them: the desk may correct a spelling
      // tomorrow, and the paper this phone is about to print may not change
      const stamp = printedStamp(lines, whoFor(pt), docFor(live))
      await db.visits.update(vid, stamp)
      return { ok: true, slip: slipDataFor({ ...live, ...stamp }, pt, dmap), fresh: live.token }
    })
    // the chime waits for the write to be real, and rings once: a second
    // print of the same paper answers `again` above and never reaches here
    if ('fresh' in out) {
      const { fresh, ...rest } = out
      signal({ kind: 'printed', token: fresh as number })
      return rest
    }
    return out
  }

  return { ok: false, why: 'Unknown ask.' }
}

/**
 * Intents apply ONE AT A TIME, in arrival order, like print jobs. Two
 * pharmacy phones ticking two lines of the same slip within milliseconds are
 * two read-modify-writes on one row; unserialised, the later write erased the
 * earlier tick. A queue of two is invisible; a lost tick at a busy counter
 * is a patient short a medicine.
 */
/**
 * A DOOR THAT CAN BE KNOCKED ON A THOUSAND TIMES A SECOND IS NOT A DOOR.
 *
 * PINs are four digits and the wire answered every guess at socket speed, so
 * any device on the clinic wifi could walk 0000..9999 in under a minute. Five
 * wrong answers from one device now cost it thirty seconds of "try later",
 * doubling each time it keeps going, and the count forgets itself after an
 * hour of quiet. The slip lookup gets the same treatment against walking the
 * day's numbers: a store scans a few slips a minute, not a hundred.
 */
const knocks = new Map<string, { n: number; until: number; at: number }>()
function knock(key: string, limit: number, penaltyMs: number): string | null {
  const now = Date.now()
  // an entry nobody has touched for an hour is somebody who went home
  if (knocks.size > 200) for (const [k2, v2] of knocks) if (now - v2.at > 3600_000) knocks.delete(k2)
  const k = knocks.get(key) ?? { n: 0, until: 0, at: now }
  if (now - k.at > 3600_000) { k.n = 0; k.until = 0 }
  k.at = now
  if (k.until > now) { knocks.set(key, k); return `Too many tries. Wait ${Math.ceil((k.until - now) / 1000)} seconds.` }
  k.n += 1
  if (k.n >= limit) {
    const strikes = Math.floor(k.n / limit)
    k.until = now + penaltyMs * Math.min(8, 2 ** (strikes - 1))
  }
  knocks.set(key, k)
  return null
}
/** a right answer clears the slate for that device */
const knockClear = (key: string) => knocks.delete(key)

/** how many DIFFERENT patients one device has opened, and when it started
 *  counting. Emptied after an hour of quiet, like the knocks above. */
const distinct = new Map<string, { ids: Set<string>; at: number }>()

let intentChain: Promise<unknown> = Promise.resolve()
function queuedIntent(job: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const next = intentChain.then(job, job)
  intentChain = next.catch(() => {})
  return next
}

function startHost(): void {
  listeners.add(async m => {
    if (mode !== 'host') return

    // OUR socket reconnected: the hub restarted or the wifi blinked, and
    // every id it ever assigned is void. Sittings survive — the PINs were
    // typed and the day is live — but nothing is pushed anywhere until each
    // phone proves itself again with its sid.
    if (m.t === 'you') {
      for (const sit of sittings.values()) sit.fromId = -1
      return
    }

    if (m.t === 'auth') {
      const role = m.role as Role
      // A job this building has not switched on has no door on any phone, so
      // it has no sign-in either. The list is the same one the heartbeat
      // sends for the door's buttons, so a role offered is exactly a role
      // admitted. The doctor is always in it, see staffRoles.
      if (!MIRROR_ROLES.includes(role) || !staffRoles().includes(role)) {
        send({ t: 'authno', to: m.from, req: m.req, why: 'That role signs in at the clinic machine itself.' })
        return
      }
      // A doctor signs in AS A ROOM, and the room must be real. With one
      // active doctor there is nothing to ask; with several, a sign-in that
      // names no room is refused rather than guessed, because every clinical
      // answer this sitting will ever get hangs off this one field.
      let doctorId: string | undefined
      if (role === 'doctor') {
        const docs = activeDoctors()
        const want = m.doctorId ? String(m.doctorId) : (docs.length === 1 ? docs[0].id : '')
        if (!want || !docs.some(d => d.id === want)) {
          send({ t: 'authno', to: m.from, req: m.req, why: 'Pick which doctor this screen belongs to.' })
          return
        }
        doctorId = want
      }
      /* TWO BRAKES, BECAUSE THE FIRST ONE IS DODGED BY HANGING UP.
         `m.from` is assigned per connection, so a device that closes its
         socket between guesses arrives as somebody new every time and never
         trips a per-device counter. The second brake is the whole door: after
         a run of wrong PINs from anyone at all, everybody waits a few seconds.
         A member of staff mistypes twice and never notices; a machine trying
         ten thousand numbers is slowed to a crawl it cannot reconnect out of. */
      /* BOTH ARE COUNTED PER ROLE BEING GUESSED. A right answer used to wipe
         the slate for the whole door, so anyone who knew the pharmacy PIN
         could type it between guesses at the doctor's and never be slowed.
         Knowing one number now buys nothing against another. */
      const mineKey = 'pin:' + String(m.from ?? '?') + ':' + role
      const doorKey = 'pin:door:' + role
      const gate = knock(mineKey, 5, 30_000) ?? knock(doorKey, 12, 5_000)
      if (gate) { send({ t: 'authno', to: m.from, req: m.req, why: gate }); return }
      const ok = await checkRolePin(role, String(m.pin ?? ''))
      if (!ok) { send({ t: 'authno', to: m.from, req: m.req, why: 'That is not right. Try again.' }); return }
      knockClear(mineKey)
      knockClear(doorKey)
      const sid2 = newSid()
      sittings.set(sid2, { role, fromId: m.from!, at: Date.now(), doctorId })
      send({ t: 'authok', to: m.from, req: m.req, sid: sid2, role, doctorId })
      pushState()
      return
    }
    if (m.t === 'resume') {
      const sit = sittings.get(String(m.sid ?? ''))
      if (sit && m.from) { sit.fromId = m.from; sit.at = Date.now(); pushState() }
      return
    }
    if (m.t === 'bye') {
      sittings.delete(String(m.sid ?? ''))
      return
    }
    if (m.t === 'say') {
      const sit = sittings.get(String(m.sid ?? ''))
      if (!sit || sit.fromId !== m.from) return
      const said = m.s as Signal
      // a phone may nudge; it may not announce something that was written down
      if (!said || !MIRROR_MAY_SAY.includes(said.kind)) return
      if (!saySeenBy(said.kind, sit.role)) return
      // this machine hears it (the doctor's bell button stops glowing), and so
      // does every other phone entitled to it, but not the one that sent it
      deliverFromWire(said)
      tellTheBuilding(said, m.from)
      return
    }
    if (m.t === 'gone') {
      // the phone's socket dropped — wifi blink, screen lock. The sitting
      // waits for its sid to resume rather than dying: signing in again for
      // every walk past the corridor's dead spot would get the PINs taped to
      // the wall. A sitting nobody resumes is swept after twelve hours.
      for (const sit of sittings.values()) if (sit.fromId === m.from) sit.fromId = -1
      return
    }
    if (m.t === 'intent') {
      const sit = sittings.get(String(m.sid ?? ''))
      if (!sit || sit.fromId !== m.from) {
        send({ t: 'done', to: m.from, req: m.req, ok: false, code: 'expired', why: 'Your sitting expired. Sign in again.' })
        return
      }
      sit.at = Date.now()
      const kind = m.kind as IntentKind
      if (!NEED[kind] || !can(NEED[kind], sit.role)) {
        send({ t: 'done', to: m.from, req: m.req, ok: false, why: 'That role may not do this.' })
        return
      }
      let out: Record<string, unknown>
      try { out = await queuedIntent(() => applyIntent(kind, (m.p ?? {}) as Record<string, unknown>, sit)) }
      catch { out = { ok: false, why: 'That did not go through. Try again.' } }
      send({ t: 'done', to: m.from, req: m.req, ...out })
      pushState()
      // the host's own screens re-read too: a token from a phone must appear
      // on the room's queue exactly like one typed at this keyboard
      window.dispatchEvent(new CustomEvent('nuskho:refresh'))
      return
    }
  })

  // I am here, every few seconds. Mirrors that cannot hear this say
  // "the clinic machine is off" instead of pretending. The same tick sweeps
  // sittings nobody has resumed since yesterday.
  setInterval(() => {
    // the heartbeat carries the building's job list so a phone that has never
    // been used can still be offered the right doors
    send({
      t: 'host', staff: staffRoles().filter(r => MIRROR_ROLES.includes(r)),
      // the rooms ride along for the door's "which doctor" question: names
      // and room numbers, the same facts painted on the board outside
      docs: activeDoctors().map(d => ({ id: d.id, nameEn: d.nameEn, nameSd: d.nameSd, room: d.room })),
    })
    const old = Date.now() - 12 * 3600 * 1000
    for (const [k, sit] of sittings) if (sit.at < old) sittings.delete(k)
  }, 4000)

  // The doctor prints, the desk refunds, a patient is closed at this
  // keyboard: every local change a mirror could care about already raises a
  // signal, so the push rides on it.
  onSignal(() => pushState())
  setInterval(() => pushState(), 7000)

  // And the signal itself goes out to the phones. This is installed on
  // `signal()` rather than on `onSignal`, which matters: only a signal raised
  // ON THIS MACHINE goes out. One that arrived from a phone has already been
  // given to everyone entitled to it, and re-broadcasting it would be a room
  // full of devices ringing each other for ever.
  setRelay(s => tellTheBuilding(s))
}

/**
 * Send a signal to every sitting allowed to hear it.
 *
 * `except` is the socket it came from, when a phone raised it: the counter who
 * pressed Coming does not need his own phone to chime at him.
 */
function tellTheBuilding(s: Signal, except?: number): void {
  for (const [, sit] of sittings) {
    if (sit.fromId < 0 || sit.fromId === except) continue
    if (!saySeenBy(s.kind, sit.role)) continue
    send({ t: 'say', to: sit.fromId, s })
  }
}

/**
 * How many phones could hear a bell right now.
 *
 * The doctor's bell says out loud whether anyone can hear it, because a bell
 * that rings in an empty room is worse than no bell. Before the wire carried
 * signals this counted only the other WINDOWS of this browser, so a clinic
 * whose compounder was on a phone was told nobody was listening while the
 * compounder sat there with the app open.
 */
export function earsOnTheWire(): number {
  if (mode !== 'host') return 0
  let n = 0
  for (const [, sit] of sittings) {
    if (sit.fromId >= 0 && saySeenBy('bell', sit.role)) n++
  }
  return n
}

/** How many devices are on the wire right now, for the Setup tab. */
export function sittingsList(): { role: Role }[] {
  return [...sittings.values()].map(s => ({ role: s.role }))
}
