import { useEffect, useState } from 'react'
import { readQrPayload } from '../print/qr'
import { ArtWaiting, RowGhost, IcScan, IcUser, IcMoney, IcQueue } from '../ui/art'
import { cleanName, cleanPhone, cleanAge, cleanCity } from '../fields'
import { NEAR } from '../data/places'
import { printedCount, type PatientPatch } from '../patient'
import { phoneKey, tell } from '../household'
import { FixPatient } from '../ui/FixPatient'
import { Note, Tip } from '../ui/Note'
import { signal } from '../ui/bus'
import Vitals from '../ui/Vitals'
import { IcWarn } from '../ui/art'
import { printToken } from '../print/print'
import { paper } from '../paper'
import { can, role, currentDoctorId, ROLE_NAME } from '../roles'
import {
/**
 * THE SINDHI ON THIS SCREEN WAS CHECKED ON 8 AUG 2026.
 *
 * Read by a Sindhi speaker on Safeer's side, along with everything else the app
 * shows or prints. What changed here, and why, because the reasoning is the
 * useful part:
 *
 *   ڏٺو ويو meant only "seen". It dropped the whole point of the button, which
 *   is that he was seen and needed NO MEDICINE. It says so now.
 *
 *   هليو ويو is "he left", and it is masculine, so it was wrong for half the
 *   people it was tapped for. موٽي ويو is what a clerk actually says about
 *   somebody who gave up waiting and went home.
 *
 *   منسوخ is administrative Urdu-flavoured Sindhi. Nobody at a counter with a
 *   queue in front of them says it. They say ڪينسل.
 *
 *   قطار is correct and لائين is what is spoken, and this screen belongs to the
 *   staff rather than to a grammarian.
 *
 * The rule: a Sindhi string is a claim in a language and does not become true
 * by being typed carefully. It needs a speaker.
 */

  activeDoctors, sittingDoctors, isSitting, setSitting, doctorById, multiRoom, visitDoctorId,
} from '../doctors'
import {
  db, uid, nextToken, nextPatientNum, findByCode, patientCode, parseCode, closeVisit,
  daySummary, markRefunded, owedRefund, markTestsPaid, markFeePaid,
  correctPatient, findByPhone,
} from '../db'
import { chargesFor, chargeTotal } from '../testfees'
import { whyItFailed } from '../fail'
import { cameFrom } from '../refer'
import { INSTANT } from '../data/vitals'
import type { Visit, VisitStatus, FeeState, Patient } from '../types'
import { isDemo } from '../version'
import { daysSinceExport } from '../safety'
import { profile, chargesFee } from '../profile'

// The compounder's whole screen. A code box, a name box, a list.
//
// Deliberately not queue-management software: no reordering, no priorities,
// no wait estimates, no "now serving" display. And deliberately no name search —
// a search box at the door is where the thirty-second budget dies. If the
// patient has no old slip, he is a new patient. Duplicates are cheap; seconds
// at the door are not.

/** Common places patients come in from. Tapped, not typed; anything else is typed once. */

/** Every way a visit can end other than a prescription. */
const OUTCOMES: { s: VisitStatus; label: string; sd: string }[] = [
  { s: 'seen', label: 'Seen, no medicine needed', sd: 'بنا دوا جي ڏٺو ويو' },
  { s: 'referred', label: 'Sent on / emergency', sd: 'اڳتي موڪليو' },
  { s: 'left', label: 'Left without being seen', sd: 'موٽي ويو' },
  { s: 'cancelled', label: 'Cancelled', sd: 'ڪينسل' },
]

const LABEL: Record<VisitStatus, string> = {
  waiting: 'waiting', done: 'printed ✓', seen: 'seen', left: 'left', cancelled: 'cancelled',
  referred: 'sent on',
}

/**
 * A barcode scanner is a keyboard that types very fast and then presses Enter.
 * It delivers the whole payload, prefix and all, into whichever box has focus.
 * So the code box accepts what a scanner sends as readily as what a thumb types,
 * and neither the compounder nor the scanner has to be configured.
 */
function scanned(v: string): string {
  const code = readQrPayload(v)
  if (code) return code
  return v.replace(/[^0-9]/g, '').slice(0, 5)
}

export default function Intake({ visits, read = true, onOpen, onChange }: {
  visits: Visit[]
  /** false until the first read of the day's visits has come back. An empty
   *  queue and an unread one look identical otherwise, and the difference is
   *  the difference between "nobody is here" and "this screen is broken". */
  read?: boolean
  onOpen: (id: string) => void
  onChange: () => void
}) {
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  /* THE HOUSEHOLD under the phone just typed, or nobody. Looked up as the
     number is typed, debounced, so the list is on the screen by the time the
     desk looks up from the keyboard. Cleared with the form. */
  const [fam, setFam] = useState<Patient[]>([])
  const [age, setAge] = useState('')
  const [sex, setSex] = useState<'' | 'M' | 'F'>('')
  const [city, setCity] = useState(NEAR[0])
  const [msg, setMsg] = useState('')
  const [names, setNames] = useState<Record<string, string>>({})
  const [ages, setAges] = useState<Record<string, string>>({})
  const [closing, setClosing] = useState<string | null>(null)
  const [closeNote, setCloseNote] = useState('')

  /**
   * WHEN A WRITE REFUSES, IT SAYS SO WHERE THE BUTTON IS.
   *
   * Every write on this screen used to be `await` with nothing around it. A
   * database that refused left the button back in its resting state, the form
   * still full, and the patient not in the list, and said nothing at all. The
   * compounder's only reasonable reading of that is that the computer is being
   * slow, so he presses it again and carries on, and at closing time the drawer
   * does not match the screen and nobody knows why.
   *
   * `where` is which button failed, because a message about adding a patient
   * that appears next to the queue is a message nobody connects to what they
   * just did. It shows at the control that refused, and it clears the moment
   * anything else is tried.
   */
  const [err, setErr] = useState<{ where: 'add' | 'code' | 'queue'; text: string } | null>(null)

  /**
   * `did` is the thing that did not happen, said in the words of this room.
   * It is the first half of the sentence a person reads, so it is never
   * "an error occurred": it is "the patient was not added".
   */
  /**
   * A THROW IS A FAILURE; A RETURNED SENTENCE IS A RULE.
   *
   * whyItFailed exists to translate a storage fault into what the person at
   * the desk should do about it, and its catch-all ends with "use the paper
   * pad and take a backup before this computer is switched off". That is the
   * right thing to say about a disk and completely the wrong thing to say
   * about a rule working as intended. So a job that wants to refuse returns
   * its own sentence instead of throwing one.
   */
  async function guard(
    where: 'add' | 'code' | 'queue', did: string, fn: () => Promise<void | string>,
  ): Promise<void> {
    setErr(null)
    try {
      const refused = await fn()
      if (refused) setErr({ where, text: refused })
    } catch (e) {
      console.error('[nuskho] ' + did, e)
      setErr({ where, text: whyItFailed(e, did) })
    }
  }

  /**
   * The building's rooms. With one doctor none of this exists on screen and
   * the desk is exactly the shipped solo product. With several, the desk picks
   * the room first — that is the order the corridor already works in: "which
   * doctor?" comes before the money — and everything below follows the pick:
   * the fee, the token numbering, the name on the receipt.
   */
  const multi = multiRoom()
  // A doctor at his own desk at eight in the evening issues tokens for HIS
  // room, so his identity seeds the pick. Everyone else starts on the first
  // sitting room. Without this, Dr Soomro's first token went to Room 1 at
  // Room 1's fee, into a row he then could not even open.
  const [selDoc, setSelDoc] = useState<string>(() => {
    const me = role() === 'doctor' ? currentDoctorId() : null
    if (me && isSitting(me) && activeDoctors().some(d => d.id === me)) return me
    return (sittingDoctors()[0] ?? activeDoctors()[0])?.id ?? ''
  })
  const sel = !multi ? undefined : (() => {
    const d = doctorById(selDoc)
    return d && !d.archived && isSitting(d.id) ? d : (sittingDoctors()[0] ?? activeDoctors()[0])
  })()

  // The money comes first here. The counter takes it and hands over a token;
  // the doctor decides later whether any of it goes back.
  // A clinic that does not charge is shown no fee anywhere: see profile.noFee.
  const takesFee = chargesFee()
  const rate = takesFee ? (sel ? sel.fee : profile().fee) : 0
  const [amt, setAmt] = useState(String(rate || ''))
  // Switching rooms re-arms the fee box with that room's rate: the desk's next
  // motion is taking that money, not remembering to retype it.
  useEffect(() => { setAmt(String(rate || '')) }, [sel?.id])   // eslint-disable-line react-hooks/exhaustive-deps
  const [fstate, setFstate] = useState<FeeState>('paid')
  const [urgent, setUrgent] = useState(false)
  // a second tap while the first is still writing gives two patients one token
  const [adding, setAdding] = useState(false)
  /* Which row has its correction box open, and the record it is correcting.
     Held as the PATIENT and not just an id, because the box shows the number,
     the old name and the corrections already made, and a box that has to fetch
     all that after it opens flickers through a wrong state first. */
  const [fixing, setFixing] = useState<{ visitId: string; pt: Patient; printed: number } | null>(null)
  const [sum, setSum] = useState<Awaited<ReturnType<typeof daySummary>> | null>(null)

  // The evening as it will be counted later. Shown now, because a figure nobody
  // sees until the end of the month is a figure nobody corrects.
  useEffect(() => { daySummary(visits).then(setSum) }, [visits])

  /* ONE PHONE, ONE HOUSEHOLD. The number is a household key, never a person:
     see household.ts. Seven digits before anything is looked up, so a desk
     that typed "03" and moved on is not shown the whole clinic. */
  useEffect(() => {
    if (!phoneKey(phone)) { setFam([]); return }
    let live = true
    const t = setTimeout(() => {
      findByPhone(phone).then(ps => { if (live) setFam(ps) }).catch(() => { if (live) setFam([]) })
    }, 350)
    return () => { live = false; clearTimeout(t) }
  }, [phone])

  if (visits.length && Object.keys(names).length !== visits.length) {
    db.patients.bulkGet(visits.map(v => v.patientId)).then(ps => {
      const m: Record<string, string> = {}
      // the age travels with the name, so the compounder's own pad can stop
      // judging a child's pulse by an adult's range
      const a: Record<string, string> = {}
      visits.forEach((v, i) => {
        m[v.id] = ps[i] ? `${ps[i]!.name} · ${patientCode(ps[i]!.num)}` : '—'
        if (ps[i]?.age) a[v.id] = ps[i]!.age!
      })
      setNames(m)
      setAges(a)
    })
  }

  async function openVisitFor(patientId: string) {
    const token = await nextToken(sel?.id)
    const id = uid()
    const n = +amt || 0
    /* NO FEE OBJECT AT ALL IN A CLINIC THAT DOES NOT CHARGE — not a waived
       zero. "Waived" says a fee existed and was forgiven, which would put every
       patient of a charity evening under a heading about the doctor's mercy and
       would be a lie about what happened at the door. */
    const fee = takesFee
      ? { amount: fstate === 'waived' ? 0 : n, state: (n === 0 ? 'waived' : fstate) as FeeState, at: Date.now() }
      : undefined
    await db.visits.add({
      id, patientId, token, status: 'waiting', createdAt: Date.now(),
      lines: [], tests: [], advice: [],
      ...(fee ? { fee } : { noFee: true }),
      urgent: urgent || undefined,
      doctorId: sel?.id,
    })
    setAmt(String(rate || ''))
    setFstate('paid')
    const wasUrgent = urgent
    setUrgent(false)
    onChange()

    // The receipt, if there is a thermal printer. Deliberately AFTER the visit
    // is written and the queue has been told: the number exists whether or not
    // anything comes out of the printer, and nothing below can undo what is
    // above it. printToken never throws and never blocks.
    const pt = await db.patients.get(patientId)
    if (pt) {
      // Tell the doctor's screen. A message, never a record: the visit is
      // already written above and does not depend on anyone hearing this.
      const said = sel ? `${pt.name} · R${sel.room}` : pt.name
      signal(wasUrgent
        ? { kind: 'urgent', token, name: said }
        : { kind: 'patient', token, name: said })
      printToken({
        token, patientName: pt.name, patientCode: patientCode(pt.num),
        ...(fee ? {
          fee: fee.amount,
          feeState: (fee.state === 'due' ? 'due' : fee.state === 'waived' ? 'waived' : 'paid') as 'due' | 'waived' | 'paid',
        } : {}),
        at: Date.now(),
        doctorEn: sel?.nameEn, doctorSd: sel?.nameSd, degreesEn: sel?.degreesEn, room: sel?.room,
      }).then(ok => { if (ok) setMsg(`Token ${token} printed.`) })
    }
    return id
  }

  /** A second copy of a token that already exists. Never a new number. */
  async function reprint(v: Visit) {
    const pt = await db.patients.get(v.patientId)
    if (!pt) return
    const f = v.fee
    // the room the token was ISSUED for, not the one selected now
    const d = multi ? doctorById(visitDoctorId(v.doctorId)) : undefined
    const ok = await printToken({
      token: v.token, patientName: pt.name, patientCode: patientCode(pt.num),
      // a token issued in a clinic with no fee carries no fee row on the reprint
      // either: the visit simply has no fee, and the receipt says nothing
      ...(f ? {
        fee: f.amount,
        feeState: (f.state === 'due' ? 'due' : f.state === 'waived' ? 'waived' : 'paid') as 'due' | 'waived' | 'paid',
      } : {}),
      at: f?.at ?? v.createdAt,
      doctorEn: d?.nameEn, doctorSd: d?.nameSd, degreesEn: d?.degreesEn, room: d?.room,
    })
    setMsg(ok ? `Token ${v.token} printed again.` : 'The receipt printer is switched off in Setup, Paper.')
  }

  /** Returning patient: they hand over the old slip, five digits, done. */
  async function lookup() {
    // the same guard addNew has: a scanner sends its own Enter after the
    // digits, and a second Enter while the first is still writing gave one
    // patient two tokens
    if (adding) return
    const n = parseCode(code)
    if (n === null) { setMsg('That number is not right. Check the slip, or add as new.'); return }
    setAdding(true)
    try {
      const p = await findByCode(code)
      if (!p) { setMsg('No patient with that number. Add as new.'); return }
      setMsg('')
      setCode('')
      onOpen(await openVisitFor(p.id))
    } finally { setAdding(false) }
  }

  /** The Open button and the scanner's Enter both come through here, so a
   *  database that refuses is reported rather than swallowed. */
  const openOld = () => guard('code', 'The patient was not opened', lookup)

  /**
   * A RETURNING PATIENT, FOUND THROUGH THE FAMILY'S PHONE.
   *
   * The desk typed a phone, the list showed the household, the desk tapped
   * the person. That is the moment a duplicate used to be born, and this is
   * the path that does not make one: his existing record, a token on it, no
   * new number. Everything else about the token is as the desk set it — the
   * fee, the room, cannot-wait — and the form clears exactly as after addNew.
   * The name box may still hold what was typed; it is not used.
   */
  async function openMember(p: Patient) {
    if (adding) return
    setAdding(true)
    try {
      await guard('add', 'The patient was not opened', async () => {
        onOpen(await openVisitFor(p.id))
        setName(''); setPhone(''); setAge(''); setSex(''); setFam([]); setNames({}); setMsg('')
      })
    } finally { setAdding(false) }
  }

  async function addNew() {
    if (!name.trim()) return
    const pid = uid()
    await db.patients.add({
      id: pid, num: await nextPatientNum(), name: cleanName(name),
      phone: cleanPhone(phone) || undefined, age: cleanAge(age) || undefined,
      sex: sex || undefined,
      city: cleanCity(city) || undefined, createdAt: Date.now(),
    })
    await openVisitFor(pid)
    setName(''); setPhone(''); setAge(''); setSex(''); setFam([]); setNames({}); setMsg('')
    // city is NOT cleared: most of the queue comes from the same place, and
    // retyping it 60 times is exactly the kind of thing that kills adoption
  }

  /**
   * OPEN THE CORRECTION BOX FOR THIS ROW.
   *
   * It counts that patient's printed slips first, because what the box has to
   * say about paper already in somebody's hand is the part a desk does not
   * expect and must not read after saving.
   */
  async function openFix(v: Visit) {
    const p = await db.patients.get(v.patientId)
    if (!p) { setMsg('That patient is no longer in the records.'); return }
    const his = await db.visits.where('patientId').equals(p.id).toArray()
    setFixing({ visitId: v.id, pt: p, printed: printedCount(his) })
  }

  async function saveFix(patch: PatientPatch): Promise<string | null> {
    if (!fixing) return 'Nothing to correct.'
    try {
      const why = await correctPatient(fixing.pt.id, patch, ROLE_NAME[role()])
      if (why) return why
      // the row's label is built from a map this screen caches, so it has to be
      // dropped or the queue keeps showing the name that was just corrected
      setNames({})
      onChange()
      return null
    } catch (e) {
      console.error('[nuskho] the correction was not saved', e)
      return whyItFailed(e, 'The correction was not saved')
    }
  }

  async function close(id: string, s: VisitStatus) {
    /* A REFUSAL IS NOT A FAILURE, AND MUST NOT BE DRESSED AS ONE.
       Throwing this into guard() ran it through whyItFailed, which matched no
       known storage fault and produced the catch-all: press it again, reload,
       use the paper pad, take a backup before switching off. All of that for a
       rule working exactly as intended. The rule says its own sentence. */
    await guard('queue', 'The token was not closed', async () => {
      if (await closeVisit(id, s, closeNote)) {
        setClosing(null)
        setCloseNote('')
        onChange()
        return ''
      }
      return 'That token has already been prescribed for. Its slip is printed, so it cannot be closed as something else.'
    })
  }

  /**
   * THE DOOR AND THE ROOM WRITE TO THE SAME ROW.
   *
   * The cuff goes on at the door while a sugar is being run in the room, so a
   * reading can land on this row between the desk last reading it and the
   * compounder finishing a pulse. Writing the map back whole, as the desk last
   * saw it, threw that reading away: it never reached the slip, and the money
   * owed for the test never appeared at this counter either, because the charge
   * is worked out from the reading. So it merges against the row as it stands
   * now, the way the room and the phones on the wire already do. A box the
   * compounder empties is still a deletion he meant, and it is honoured.
   *
   * And it goes through `guard` like every other write here. Before, a refusal
   * was swallowed whole: the reading vanished without a word, and a blood
   * pressure the compounder is certain he took is not there when the doctor
   * opens the room.
   */
  async function saveVitals(v: Visit, nv: Record<string, string>) {
    await guard('queue', 'The reading was not saved', async () => {
      const refused = await db.transaction('rw', db.visits, async (): Promise<string | void> => {
        const live = await db.visits.get(v.id)
        if (!live) return
        // A PRINTED SLIP DOES NOT GAIN A READING. This row can be a minute old:
        // the room may have printed since the desk last drew it, and a reading
        // written now would appear on every reprint of a slip that never
        // carried it. The live row is what decides, not the desk's copy.
        if (live.printedAt)
          return 'The reading was not saved, because this slip has already been printed. Tell the doctor the reading.'
        const merged: Record<string, string> = { ...(live.vitals ?? {}) }
        const before = v.vitals ?? {}
        for (const k of new Set([...Object.keys(nv), ...Object.keys(before)])) {
          const s = (nv[k] ?? '').trim()
          if (s) merged[k] = s
          else if (before[k] !== undefined && !nv[k]) delete merged[k]
        }
        await db.visits.update(v.id, { vitals: merged })
      })
      onChange()
      return refused
    })
  }

  /**
   * Who may open a row into the prescription screen. The compounder serves
   * every room; a signed-in doctor opens his own. The router in App.tsx
   * enforces the same rule, so this is the courtesy and that is the gate.
   */
  const mayOpen = (v: Visit) =>
    can('prescribe') && (!multi || role() !== 'doctor' || !currentDoctorId()
      || visitDoctorId(v.doctorId) === currentDoctorId())

  /** "R2 · Dr S. Soomro", for the mixed list a shared desk reads. */
  const roomTag = (v: Visit): string => {
    if (!multi) return ''
    const d = doctorById(visitDoctorId(v.doctorId))
    return d ? `R${d.room} ${d.nameEn} · ` : ''
  }

  /**
   * "walked over from R1". The desk has to know, because a referred patient is
   * standing in the corridor rather than sitting where he was told to sit, and
   * because the fee on this token belongs to the SECOND room. No reason, no
   * finding, no medicine: the queue is read by the counter, and none of that
   * is the counter's. Just where he came from.
   */
  const fromTag = (v: Visit): string => {
    const d = cameFrom(v, visits)
    return d ? `walked over from R${d.room} · ` : ''
  }

  /**
   * WHOSE SCREEN IS THIS, AND WHAT SHOULD BE AT THE TOP OF IT.
   *
   * One component serves the counter, the compounder and the doctor, because
   * in a one room clinic they are frequently the same person and splitting it
   * would mean maintaining the same queue three times.
   *
   * But the order was written for the counter, and it stayed that way for the
   * doctor. Safeer signed in as the doctor in a two room clinic and got, top to
   * bottom: which room are you (a question he had just answered at the door),
   * the old-slip box, then the whole New patient form with the fee, and only
   * then, below all of it, his own patients. He asked whether he had opened the
   * compounder's screen or the receptionist's. That is the correct reading of
   * what was on the page.
   *
   * So the doctor's queue leads for the doctor, and taking a patient in stays
   * on the screen underneath, because a solo doctor really does do both. Nobody
   * else's order changes.
   */
  const queueFirst = role() === 'doctor'

  /** The desk's own work: find a returning patient, or take a new one in. */
  const intakeBlock = (
    <>
      <h2 style={multi && !queueFirst ? { marginTop: 22 } : { marginTop: queueFirst ? 30 : undefined }}>
        <IcScan size={17} /> Been here before? Number from the old slip, or scan it
      </h2>
      <div className="row coderow">
        <div className="fld" style={{ flex: 2 }}>
          <input value={code} inputMode="numeric" maxLength={13} placeholder="the number on the slip"
                 className="codebox"
                 onChange={e => { setCode(scanned(e.target.value)); setMsg(''); setErr(null) }}
                 onKeyDown={e => { if (e.key === 'Enter') openOld() }} />
        </div>
        {/* five was hard-coded here too, so patient 10000 could not be typed in
            at all — the Open button stayed grey however correct the number was */}
        <button className="btn" style={{ flex: 1 }} onClick={openOld} disabled={code.length < 5}>Open</button>
      </div>
      {msg && <p className="hint" style={{ color: '#8a5b00' }}>{msg}</p>}
      {err?.where === 'code' && (
        <div className="saidno"><Note tone="stop" title="Not opened">{err.text}</Note></div>
      )}
      <Tip tone="info">
        A USB barcode scanner types into this box like a keyboard. Point it at the square on
        the patient's old slip and his record opens. No software, nothing to connect.
        A phone camera cannot take its place: on the clinic's own wifi a browser is not
        allowed to open a camera at all, so scanning happens at this desk.
      </Tip>

      <h2 id="newpatient" style={{ marginTop: 24 }}><IcUser size={17} /> New patient</h2>
      {queueFirst && (
        <p className="hint" style={{ marginTop: -6 }}>
          Normally the counter does this. It is here because plenty of evenings there is
          nobody else at the door.
        </p>
      )}
      <div className="fld"><label>Name — نالو</label>
        <input value={name} onChange={e => setName(e.target.value)}
               onKeyDown={e => { if (e.key === 'Enter') addNew() }} /></div>
      <div className="row">
        <div className="fld"><label>Phone — optional</label>
          <input value={phone} onChange={e => setPhone(e.target.value.replace(/[^0-9+ ]/g, '').slice(0, 15))} inputMode="numeric" /></div>
        <div className="fld"><label>Age — optional</label>
          {/* digits only, and nothing above 120: "231321" printed on a real slip */}
          <input value={age} inputMode="numeric" maxLength={3}
                 onChange={e => {
                   const v = e.target.value.replace(/\D/g, '').slice(0, 3)
                   if (v === '' || +v <= 120) setAge(v)
                 }} /></div>
        {/* MAN OR WOMAN.
            The slip has printed this beside the age since the first sheet and
            nothing ever collected it, so the space was always empty. It is two
            taps, it is optional like the age, and it is what the pharmacy and
            the next doctor read first. Tapping the same one again clears it,
            because a desk that cannot undo a wrong tap is a desk that argues
            with a patient. */}
        <div className="fld"><label>Man or woman — optional</label>
          <div className="chips">
            {([['M', 'Man'], ['F', 'Woman']] as const).map(([k, l]) => (
              <button key={k} className={'chip' + (sex === k ? ' have' : '')}
                      onClick={() => setSex(sex === k ? '' : k)}>{l}</button>
            ))}
          </div>
        </div>
      </div>
      {/* THIS NUMBER HAS BEEN HERE BEFORE. The list, never a decision: one
          phone serves a household, so the desk is shown the family and picks.
          Tapping a person opens his existing record with a token on it and
          issues no new number. Adding as new stays one button away, because
          the child with the elder's phone is a new patient. */}
      {fam.length > 0 && (
        <div className="famlist">
          <b>This phone is already here — {fam.length === 1 ? 'is it the same person?' : 'which one is it?'}
            <i className="sd cl-block">هي فون نمبر اڳ ئي موجود آهي — {fam.length === 1 ? 'ڇا هي اهو ساڳيو مريض آهي؟' : 'هي انهن مان ڪهڙو مريض آهي؟'}</i></b>
          <div className="chips">
            {fam.slice(0, 8).map(p => (
              <button key={p.id} className="chip fam" disabled={adding} onClick={() => openMember(p)}>
                <IcUser size={13} /> {tell(p)}{p.city ? <small> · {p.city}</small> : null}
              </button>
            ))}
          </div>
          <span className="unit">Tap the person to give them a token on their old number. Somebody new in
            the family: fill the name and add as new, same phone.
            <i className="sd cl-block">پراڻي نمبر تي ٽوڪن ڏيڻ لاءِ مريض تي ڪلڪ ڪريو. گهر جو نئون ڀاتي هجي ته:
              نالو لکي نئين مريض طور شامل ڪريو، فون ساڳيو رهندو.</i></span>
        </div>
      )}
      <div className="fld"><label>City or village — شهر</label>
        <div className="chips">
          {NEAR.map(c => (
            <button key={c} className={'chip' + (city === c ? ' have' : '')}
                    onClick={() => setCity(c)}>{c}</button>
          ))}
        </div>
        <input value={city} onChange={e => setCity(e.target.value)}
               placeholder="or type somewhere else" />
        <span className="unit">Stays set between patients, because most of a queue comes from the same place.</span>
      </div>
      <label className="check urgentbox">
        <input type="checkbox" checked={urgent} onChange={e => setUrgent(e.target.checked)} />
        <span><IcWarn size={15} /> <b>This one cannot wait</b>
          <small>Goes to the top of the list in red, and the doctor's screen is told at once.
            Use it for the patient in front of you, not as a guess about how ill somebody is.</small></span>
      </label>

      {/* the fee at the door, only in a clinic that charges one */}
      {takesFee && (
      <div className="fld feerow">
        <label><IcMoney size={13} /> Fee taken now &nbsp; فيس</label>
        <div className="row">
          <input value={amt} inputMode="numeric" placeholder="Rs"
                 onChange={e => setAmt(e.target.value.replace(/\D/g, '').slice(0, 6))} />
          {([['paid', 'Received'], ['due', 'Not paid yet'], ['waived', 'Free']] as const).map(([k, l]) => (
            <button key={k} className={'chip' + (fstate === k ? ' have' : '')}
                    onClick={() => { setFstate(k); if (k === 'waived') setAmt('0') }}>{l}</button>
          ))}
        </div>
        {rate > 0 && +amt !== rate && fstate !== 'waived' && (
          <span className="unit">The doctor's rate is Rs {rate}.
            <button className="lnk" onClick={() => setAmt(String(rate))}>use it</button></span>
        )}
      </div>
      )}

      <button className="btn wide" disabled={!name.trim() || adding}
              onClick={async () => {
                if (adding) return
                setAdding(true)
                try { await guard('add', 'The patient was not added', addNew) }
                finally { setAdding(false) }
              }}>
        {adding ? 'Adding…' : <>Add to queue &nbsp; لائين ۾ شامل ڪريو</>}
      </button>
      {/* Under the button that refused, not in a corner, and it does not
          disappear on its own: the queue is the record of who paid, and a
          person needs as long as they need to read why somebody is missing
          from it. */}
      {err?.where === 'add' && (
        <div className="saidno" style={{ marginTop: 10 }}>
          <Note tone="stop" title="Not added">{err.text}</Note>
        </div>
      )}
      <p className="hint">No old slip? Add as new. A duplicate costs nothing; asking questions at the door costs the evening.</p>
    </>
  )

  return (
    <div className="pane">
      <BackupNudge />

      {/* TONIGHT. Only a building with several rooms sees this. The default is
          that everyone active is sitting, so the normal evening costs the desk
          nothing; the strip earns its place on the night a doctor does not
          come, and as the switch that decides where the next token goes. */}
      {multi && (
        <>
          <h2><IcQueue size={17} /> Tonight <span className="sd">اڄ رات</span></h2>
          <div className="rooms">
            {activeDoctors().map(d => {
              const mine = visits.filter(v => visitDoctorId(v.doctorId) === d.id)
              const waiting = mine.filter(v => v.status === 'waiting').length
              const nextTok = mine.reduce((m, v) => Math.max(m, v.token), 0) + 1
              const sitting = isSitting(d.id)
              const on = sel?.id === d.id
              return (
                <div key={d.id} className={'roomcard' + (on ? ' on' : '') + (sitting ? '' : ' off')}>
                  <button className="rc-main" disabled={!sitting} onClick={() => setSelDoc(d.id)}>
                    <span className="rc-room">R{d.room}</span>
                    <span className="rc-who"><b>{d.nameEn}</b>{d.nameSd ? <i className="sd">{d.nameSd}</i> : null}</span>
                    {sitting
                      ? <small>Rs {d.fee} · {waiting} waiting · next token {nextTok}</small>
                      : <small>not sitting tonight</small>}
                  </button>
                  <button className="lnk rc-sit" onClick={() => {
                    setSitting(d.id, !sitting)
                    if (sitting && sel?.id === d.id) {
                      const next = sittingDoctors().find(x => x.id !== d.id)
                      if (next) setSelDoc(next.id)
                    }
                  }}>{sitting ? 'not in tonight' : 'sitting after all'}</button>
                </div>
              )
            })}
          </div>
          {sel && (
            <p className="hint">
              {/* He answered "which doctor" at the door thirty seconds ago. Saying
                  it back to him as a statement, not as a fresh question, is the
                  difference between a screen that knows him and one that forgot. */}
              {queueFirst
                ? <>You are in <b>Room {sel.room}</b>. The queue below is yours, and any token you
                    take is issued for your room at your fee. The other rooms are here so you can
                    see the evening, and to hand the desk over if you take a token for a colleague.</>
                : <>Tokens below are issued for <b>Room {sel.room} · {sel.nameEn}</b>, at his fee.
                    Tap another room to change.</>}
            </p>
          )}
        </>
      )}

      {!queueFirst && intakeBlock}

      <h2 style={{ marginTop: 22 }}><IcQueue size={17} /> Today — {visits.length}</h2>
      {sum && visits.length > 0 && (
        <div className="daybar">
          <span><b>{sum.printed}</b> printed</span>
          {sum.waiting > 0 && <span><b>{sum.waiting}</b> waiting</span>}
          {sum.seen > 0 && <span><b>{sum.seen}</b> seen only</span>}
          {sum.left + sum.cancelled > 0 && <span><b>{sum.left + sum.cancelled}</b> left / cancelled</span>}
          {sum.referred > 0 && <span><b>{sum.referred}</b> sent on</span>}
          {(takesFee || sum.collected > 0) && <span className="money"><b>Rs {sum.collected}</b> in hand</span>}
          {sum.toRefund > 0 && <span className="money back"><b>Rs {sum.toRefund}</b> to give back
            <small> ({sum.refundCount})</small></span>}
          {sum.due > 0 && <span className="money due"><b>Rs {sum.due}</b> due</span>}
          {sum.testsTaken > 0 && <span className="money"><b>Rs {sum.testsTaken}</b> tests</span>}
          {sum.testsOwed > 0 && <span className="money due"><b>Rs {sum.testsOwed}</b> tests to collect
            <small> ({sum.testsOwedCount})</small></span>}
          {takesFee && sum.unrecorded > 0 && <span className="soft">{sum.unrecorded} with no fee recorded</span>}
        </div>
      )}
      {!visits.length && !read && <RowGhost rows={3} />}
      {!visits.length && read && (
        <div className="blank">
          <ArtWaiting />
          <b>Nobody waiting yet</b>
          {/* The form is above for the desk and below for the doctor, so the
              empty state cannot say "above" to everyone. For the doctor it
              carries the jump instead, which keeps the page order stable
              between an empty queue and a full one. */}
          {queueFirst ? (
            <>
              <p>The counter's tokens appear here as they are taken.</p>
              <button className="btn" onClick={() => {
                document.getElementById('newpatient')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              }}>Take a patient in yourself</button>
            </>
          ) : (
            <p>Take the fee, add the patient above, and the number appears here.</p>
          )}
        </div>
      )}
      {/* Above the list, because everything that can fail down there is about a
          row in it: closing a token, taking test money, handing back a refund.
          The row itself is too narrow to carry three sentences a person has to
          act on. */}
      {err?.where === 'queue' && (
        <div className="saidno"><Note tone="stop" title="That did not go through">{err.text}</Note></div>
      )}
      <div className="qlist">
      {[...visits].sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0)).map(v => {
        const shut = v.status !== 'waiting'
        return (
          <div key={v.id} className={`qwrap ${shut ? 'shut' : ''}`}>
            <button className={`qrow ${v.status === 'done' ? 'done' : ''}${v.urgent && v.status === 'waiting' ? ' urgent' : ''}${mayOpen(v) ? '' : ' flat'}${!mayOpen(v) && can('prescribe') ? ' notmine' : ''}`}
                    onClick={() => mayOpen(v) && onOpen(v.id)}
                    disabled={!mayOpen(v)}>
              <span className="tk">{v.token}</span>
              <span className="nm">{names[v.id] ?? '…'}
                <small>
                  {roomTag(v)}
                  {fromTag(v)}
                  {can('history')
                    ? (v.lines.length ? `${v.lines.length} medicine${v.lines.length === 1 ? '' : 's'}` : 'no prescription yet')
                    : (v.printedAt ? 'prescription printed' : 'with the doctor')}
                  {v.fee ? ` · ${v.fee.state === 'waived' ? 'fee waived'
                    : v.fee.state === 'due' ? `Rs ${v.fee.amount} due` : `Rs ${v.fee.amount} received`}` : ''}
                  {/* The note somebody typed when they closed it. It was
                      accepted by the database and shown nowhere, so the reason
                      a token ended was written down and then lost. */}
                  {v.closeNote ? <i className="cnote">{v.closeNote}</i> : null}
                </small>
              </span>
              {v.urgent && v.status === 'waiting'
                ? <span className="uflag"><IcWarn size={13} /> cannot wait</span>
                : <span className={`st s-${v.status}`}>{LABEL[v.status]}</span>}
            </button>

            {/* EVERYTHING A ROW CAN DO, IN ONE FOOTER ATTACHED TO IT.
                These were loose children of the wrapper: the cuff button, two
                or three links, and sometimes a money panel, each its own block,
                stacked down the page under a card that had already visually
                ended. On the two-column desktop queue they read as debris
                between the rows rather than as parts of one, and it was not
                obvious which row "close without a prescription" belonged to.
                One footer, hairline above it, links along it; the panels that
                need the full width take it (see .qfoot in app.css). */}
            <div className="qfoot">
            {/* The cuff goes on after the token, at the door or just inside it.
                It is the compounder's job and his screen, so it lives here and
                not in the room. Only what he fills is printed. */}
            {v.status === 'waiting' && (
              <Vitals which="vital" value={v.vitals ?? {}}
                      age={ages[v.id]}
                      onChange={nv => saveVitals(v, nv)} />
            )}

            {/* THE NAME TYPED WRONG THIRTY SECONDS AGO.
                On the row rather than in a patients screen, because this is
                where the mistake is noticed: the desk reads the queue back,
                sees "Wazeer", and the patient is still standing there. A
                correction that costs a walk to another screen is a correction
                that becomes a duplicate record instead.
                Behind `money`, which the counter, the compounder and the
                doctor hold and the pharmacy does not. */}
            {can('money') && (
              fixing?.visitId === v.id ? (
                <FixPatient pt={fixing.pt} printed={fixing.printed} by={ROLE_NAME[role()]}
                            onSave={saveFix} onClose={() => setFixing(null)} />
              ) : (
                <button className="lnk qclose" onClick={() => openFix(v)}>correct these details · تفصيل درست ڪريو</button>
              )
            )}

            {/* Reprint. Thermal rolls jam, run out, and get torn across the
                number. The token already exists in the record, so printing it
                again is not issuing anything — it is a second copy of a fact. */}
            {paper().token && (
              <button className="lnk qclose" onClick={() => reprint(v)}>print the token again</button>
            )}

            {/* A token nobody closes sits "waiting" for ever and quietly makes
                the evening's figures a lie. One tap, four honest endings. */}
            {/* The doctor sent this one back for money. It has to be loud at the
                counter, because the patient is walking past it right now. */}
            {/* THE MONEY FOR A TEST DONE IN THE ROOM.
                The doctor asked for it, the compounder did it there and then,
                and the patient pays on the way out. So it is owed from the
                moment the reading exists and it is collected here, at the
                door, by the person who did it. It is not a refund and it does
                not look like one: green, because money is coming in. */}
            {can('tests') && !v.testsPaidAt && chargesFor(v.vitals, INSTANT).length > 0 && (
              <div className="collect">
                <b>Take Rs {chargeTotal(chargesFor(v.vitals, INSTANT))} for the test{chargesFor(v.vitals, INSTANT).length === 1 ? '' : 's'}</b>
                <span>{chargesFor(v.vitals, INSTANT).map(c => `${c.en} Rs ${c.amount}`).join(' · ')}</span>
                <button className="btn" onClick={() => guard('queue', 'The test money was not marked as taken', async () => {
                  await markTestsPaid(v.id); onChange()
                })}>
                  Received
                </button>
              </div>
            )}

            {owedRefund(v) && (
              <div className="refund">
                <b>Give back Rs {v.fee!.refund}</b>
                {v.fee!.refundNote ? <span>{v.fee!.refundNote}</span> : null}
                <button className="btn warn" onClick={() => guard('queue', 'The refund was not marked as handed back', async () => {
                  await markRefunded(v.id); onChange()
                })}>
                  Handed back
                </button>
              </div>
            )}

            {/* Money promised at the door and paid on the way out. Without this
                button a fee marked "not paid yet" stayed a debt for ever, the
                figures under-counted the drawer, and the owed list slowly
                filled with people who had in fact paid. */}
            {v.fee?.state === 'due' && v.fee.amount > 0 && (
              <button className="lnk qclose" onClick={() => guard('queue', 'The money was not marked as received', async () => {
                // Only the state changes, and on the fee as it stands NOW: see
                // markFeePaid. When that is not the amount this row was showing,
                // the desk is told what was actually recorded.
                const shown = v.fee!.amount
                const fee = await markFeePaid(v.id)
                onChange()
                if (!fee) return 'That token is gone.'
                if (fee.state !== 'paid')
                  return 'Nothing was marked as received: this fee is no longer owed. It was changed in the room.'
                if (fee.amount !== shown)
                  return `Rs ${fee.amount} was recorded as received, not Rs ${shown}. The fee was changed in the room, so take Rs ${fee.amount}.`
              })}>Rs {v.fee.amount} received now</button>
            )}

            {!v.printedAt && (
              closing === v.id ? (
                <div className="closebox">
                  {OUTCOMES.map(o => (
                    <button key={o.s} className="chip" onClick={() => close(v.id, o.s)}>
                      {o.label} <span className="sd">{o.sd}</span>
                    </button>
                  ))}
                  {/* THE ONE LINE THAT SAYS WHY.
                      `closeVisit` has taken a note since it was written and
                      nothing ever passed one, so every ending in the record
                      was a bare word: "referred", "left". At the end of the
                      month that answers nothing. "Sent to Chandka, chest pain"
                      is the sentence somebody actually wants six weeks later,
                      and the desk is the only place it is known.

                      Optional and typed BEFORE the ending is picked, because
                      the ending is the thing that closes the box: asking for
                      the note afterwards means asking a compounder to come
                      back to a row he has finished with. */}
                  <input className="closenote" value={closeNote} maxLength={80}
                         placeholder="one line, if it helps: sent where, or why"
                         onChange={e => setCloseNote(e.target.value)} />
                  <button className="lnk" onClick={() => { setClosing(null); setCloseNote('') }}>keep waiting</button>
                </div>
              ) : (
                <button className="lnk qclose" onClick={() => setClosing(v.id)}>
                  {shut ? 'change' : 'close without a prescription'}
                </button>
              )
            )}
            </div>
          </div>
        )
      })}
      </div>
      {visits.length > 0 &&
        <p className="hint">Tap <b>any</b> row, in any order. The queue does not force you.</p>}

      {queueFirst && intakeBlock}
    </div>
  )
}

/**
 * Nothing here protects against the disk dying except a file that has actually
 * left the machine. Said once, quietly, and only when it is true.
 */
function BackupNudge() {
  const d = daysSinceExport()
  // The practice copy saves nothing to a file on purpose, so nagging a visitor
  // to back it up would contradict the banner right above that says so.
  if (isDemo) return null
  if (d !== null && d < 7) return null
  // Never a backup at all is a different situation from an old one, and the
  // tone says which: one is a problem now, the other is drifting toward one.
  return (
    <Note tone={d === null ? 'stop' : 'warn'}
          title={d === null ? 'No backup has ever been saved' : `Last backup was ${d} days ago`}>
      A copy inside this machine does not survive the machine. Go to
      <b> Setup, Backup, Save the full backup</b>, onto a pen drive.
    </Note>
  )
}
