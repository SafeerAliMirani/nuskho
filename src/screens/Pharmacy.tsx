import { useState } from 'react'
import { db, patientCode } from '../db'
import { readQrPayload } from '../print/qr'
import { IcPill, IcScan, ArtSlip, ArtPrinter } from '../ui/art'
import { course } from '../course'
import { storeSeesTheDay } from '../store'
import { whyItFailed } from '../fail'
import { Note } from '../ui/Note'
import type { Visit, RxLine } from '../types'

/**
 * The pharmacy counter, single-machine version.
 *
 * This screen reads only what was PRINTED — the same lines the patient is
 * already carrying on paper — and records what was actually handed over. That
 * boundary is the whole design (see docs/decisions/nuskho-pharmacy.md): no
 * queue, no fees, no history, no diagnosis, and no patient screen. You can
 * open a slip; you cannot open a person.
 *
 * On one machine "arriving at the counter" simply means printedAt is set. The
 * multi-device handoff, stock, and billing come later and slot in behind this
 * same screen; nothing here will need to be unlearned.
 */


const lineDone = (l: RxLine) => l.given !== undefined

export default function Pharmacy({ visits, onChange }: {
  visits: Visit[]
  onChange: () => void
}) {
  const [q, setQ] = useState('')
  const [names, setNames] = useState<Record<string, { name: string; code: string; live: string }>>({})
  const [open, setOpen] = useState<string | null>(null)
  /** Inline partial-give count, replacing prompt(): see Mirror.tsx's shop
   *  counter for why a dialog dies silently on iOS. */
  const [askIdx, setAskIdx] = useState<number | null>(null)
  const [askVal, setAskVal] = useState('')

  // Printed today, newest first: the short list a counter actually works from.
  const printed = visits
    .filter(v => v.printedAt && v.lines.length > 0)
    .sort((a, b) => (b.printedAt ?? 0) - (a.printedAt ?? 0))

  if (printed.length && Object.keys(names).length !== printed.length) {
    db.patients.bulkGet(printed.map(v => v.patientId)).then(ps => {
      /* THE NAME AND NUMBER ON THE PAPER, NOT ON TODAY'S RECORD.
         Every slip here has been printed, so it carries the patient as it
         named him (`who`). After a merge or a corrected spelling the live
         record says something else, the counter was shown that, and in a
         rented shop the number scanned off the paper answered "No slip with
         that number". `code` is what the paper says; `live` is the record's
         number now, kept so that either one finds the slip. Slips printed
         before the freeze existed have no `who` and read the record, as
         before. */
      const m: Record<string, { name: string; code: string; live: string }> = {}
      printed.forEach((v, i) => {
        const live = ps[i] ? patientCode(ps[i]!.num) : ''
        m[v.id] = {
          name: v.who?.name ?? ps[i]?.name ?? '—',
          code: v.who ? patientCode(v.who.num) : live,
          live,
        }
      })
      setNames(m)
    })
  }

  /** The scan box accepts what a wedge scanner types or what a thumb types. */
  const scanned = (v: string) => readQrPayload(v) ?? v.replace(/[^0-9]/g, '')
  const needle = scanned(q)

  /**
   * A SHOP RENTING SPACE IS SHOWN ONE SLIP, NEVER THE DAY. See store.ts.
   *
   * And it is found by the PATIENT NUMBER, which is printed large on the paper
   * and encoded in the square beside it, never by the bare token. Tokens count
   * from one in every room every evening, so "7" is not a way to identify a
   * person; in a shop that serves several doctors it is barely a way to
   * identify a slip.
   */
  const wholeDay = storeSeesTheDay()

  /** Leading zeros are decoration on a printed number, and a scanner is exact.
   *  Everything else must match in full: `includes` let a single digit open
   *  somebody's prescription, because every code contains a 1 somewhere. */
  const sameCode = (a: string, b: string) =>
    !!a && !!b && a.replace(/^0+/, '') === b.replace(/^0+/, '')

  const shown = printed.filter(v => {
    if (!needle) return wholeDay
    const n = names[v.id]
    if (n && (sameCode(n.code, needle) || sameCode(n.live, needle))) return true
    // The clinic's own counter, already looking at the day, may narrow it with
    // a few digits or a token. A shop renting space is not looking at the day,
    // so for it there is nothing to narrow and only the full number opens one.
    return wholeDay && (String(v.token) === needle
      || (!!n && (n.code.includes(needle) || n.live.includes(needle))))
  })

  /**
   * EVERY TICK AT THIS COUNTER GOES THROUGH HERE.
   *
   * A tick is the record that a patient was handed a medicine. It was an
   * unguarded `await` with a redraw after it, so a database that refused left
   * the box unticked, the screen unchanged and nothing said. The person behind
   * the counter taps it again, decides the tablet is slow, and hands over the
   * bag anyway, and the record says the course was never given.
   *
   * Which is worse here than at the door, in one specific way: the door's
   * mistake costs money and this one is the answer to "did he get his
   * antibiotics".
   */
  const [err, setErr] = useState('')

  async function guard(did: string, fn: () => Promise<void>) {
    setErr('')
    try { await fn() } catch (e) {
      console.error('[nuskho] ' + did, e)
      setErr(whyItFailed(e, did))
    }
  }

  /**
   * TICKING OFF WRITES THE WHOLE LINE LIST BACK, SO IT HAS TO START FROM THE
   * LIVE ONE.
   *
   * This counter holds a copy of the visit from whenever the screen last
   * refreshed. The doctor can amend a prescription after it is printed — that
   * is a feature, and the amendment is counted on the slip. Rebuilding the
   * array from this screen's copy and putting it back therefore undoes any
   * amendment made since, silently, at the moment a box is handed over.
   *
   * So the write re-reads inside a transaction and maps over the LIVE lines.
   * If the prescription changed shape underneath, the tick is refused rather
   * than applied to a line that is no longer the one that was tapped: the
   * medicine at that position may now be a different medicine.
   */
  async function setGiven(v: Visit, i: number, given: number | undefined) {
    await guard('That was not ticked off', async () => {
      await db.transaction('rw', db.visits, async () => {
        const live = await db.visits.get(v.id)
        if (!live) return
        if (live.lines.length !== v.lines.length || live.lines[i]?.drugId !== v.lines[i]?.drugId)
          throw new Error('This slip was changed by the doctor a moment ago. Open it again.')
        const lines = live.lines.map((l, k) => {
          if (k !== i) return l
          const { given: _g, ...rest } = l
          return given === undefined ? rest : { ...rest, given }
        })
        const all = lines.every(lineDone)
        await db.visits.update(v.id, {
          lines,
          dispensedAt: all ? (live.dispensedAt ?? Date.now()) : undefined,
        })
      })
      onChange()
    })
  }

  /** The same, for the whole slip at once. Here a changed prescription is not
   *  a refusal: handing everything over covers whatever is on the live slip,
   *  including a line the doctor added since this screen last looked. */
  async function giveAll(v: Visit) {
    await guard('The slip was not marked handed over', async () => {
      await db.transaction('rw', db.visits, async () => {
        const live = await db.visits.get(v.id)
        if (!live) return
        const lines = live.lines.map(l => lineDone(l) ? l : { ...l, given: course(l).n })
        await db.visits.update(v.id, { lines, dispensedAt: Date.now() })
      })
      onChange()
    })
  }

  const at = (t?: number) =>
    t ? new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : ''

  return (
    <div className="pane">
      {/* At the top, not beside a line: this counter's rows are a list of
          medicines and a sentence squeezed between two of them reads as part of
          the prescription. */}
      {err && <div className="saidno"><Note tone="stop" title="That did not go through">{err}</Note></div>}
      <h2><IcScan size={17} /> The slip's number, typed or scanned</h2>
      <div className="fld">
        <input value={q} inputMode="numeric"
               placeholder="patient number or token from the slip"
               style={{ fontSize: 22, letterSpacing: 4, fontWeight: 700 }}
               onChange={e => setQ(e.target.value)} />
      </div>
      <p className="hint">
        This desk sees printed prescriptions only: the lines, the counts, nothing else.
        There is no patient search here, on purpose.
      </p>

      <h2 style={{ marginTop: 18 }}><IcPill size={17} />{' '}
        {wholeDay ? 'Printed today' : 'The slip in front of you'}</h2>
      {/* AN EMPTY COUNTER IS THE NORMAL STATE HERE, NOT A FAULT.
          This desk spends most of the evening with nothing on it: a slip
          arrives, is handed over, and the screen is bare again until the next
          one. It used to say so in one grey sentence on a blank white page,
          which reads as a screen that has failed to load rather than one
          waiting. It gets the same picture-and-sentence treatment the queue's
          empty state has, and it says which of the three silences this is. */}
      {shown.length === 0 && (
        <div className="blank">
          {/* `live` runs the sheet and the ready light: the counter is waiting on a
              machine, not on a person, and a still drawing of a printer on an
              empty screen reads as a screen that failed to load. */}
          {printed.length === 0 && !needle ? <ArtPrinter className="live" /> : <ArtSlip />}
          <b>
            {!wholeDay && !needle ? 'Waiting for a slip'
              : printed.length === 0 ? 'Nothing printed yet'
              : 'No slip with that number'}
          </b>
          <p>
            {!wholeDay && !needle
              ? 'Type the patient number from the paper, or point the scanner at the square on it. This counter opens one slip at a time and is not shown the day\u2019s patients.'
              : printed.length === 0
              ? 'Slips appear here the moment the room prints them.'
              : 'Check the number against the paper. It is the big one under the patient\u2019s name, not the token.'}
          </p>
        </div>
      )}

      {shown.map(v => {
        const n = names[v.id]
        // A shop that scanned a number wants the medicines, not a row to tap.
        // Its screen holds one slip at a time, so there is nothing to collapse.
        const isOpen = open === v.id || (!wholeDay && shown.length === 1)
        const done = !!v.dispensedAt
        const shorts = v.lines.filter(l => lineDone(l) && (l.given ?? 0) < course(l).n).length
        return (
          <div className={'line' + (done ? '' : '')} key={v.id} style={done ? { opacity: .62 } : undefined}>
            <div className="hd" style={{ cursor: 'pointer' }}
                 onClick={() => setOpen(isOpen ? null : v.id)}>
              <div>
                <b>Token {v.token} · {n?.name ?? '—'}</b>
                <small>
                  No. {n?.code} · printed {at(v.printedAt)}
                  {done ? ` · given ${at(v.dispensedAt)}` : ''}
                  {shorts > 0 ? ` · ${shorts} line${shorts > 1 ? 's' : ''} short` : ''}
                </small>
              </div>
              <span className="lnk">{isOpen ? 'close' : done ? 'given ✓' : `${v.lines.length} medicines`}</span>
            </div>

            {isOpen && (
              <>
                {v.lines.map((l, i) => {
                  const c = course(l)
                  const g = l.given
                  return (
                    <div className="row" key={i}
                         style={{ alignItems: 'baseline', gap: 10, padding: '7px 0', borderTop: '1px solid #eef2f0' }}>
                      <button className={'chip tickbtn ' + (lineDone(l) ? 'on' : '')}
                              onClick={() => setGiven(v, i, lineDone(l) ? undefined : c.n)}>
                        {lineDone(l) ? '✓' : '+'}
                      </button>
                      <div style={{ flex: 1 }}>
                        <b style={{ fontSize: 14 }}>
                          {l.snap?.brand ?? '?'} {l.snap?.strength ?? ''}
                        </b>
                        <small style={{ display: 'block', color: 'var(--mut)' }}>
                          {c.n > 0 ? `${c.n} ${c.unit} · ${l.days} days` : c.unit}
                          {lineDone(l) && g !== undefined && c.n > 0 && g < c.n
                            ? ` · gave ${g}, short ${c.n - g}` : ''}
                        </small>
                      </div>
                      {c.n > 0 && !done && lineDone(l) && (
                        askIdx === i ? (
                          <span className="row" style={{ gap: 6, alignItems: 'center' }}>
                            <input type="text" inputMode="numeric" autoFocus
                                   value={askVal} style={{ width: 64, fontSize: 18, padding: '6px 8px' }}
                                   onChange={e => setAskVal(e.target.value.replace(/[^0-9]/g, ''))} />
                            <button className="chip on" onClick={() => {
                              const k = Math.max(0, Math.min(c.n, +askVal || 0))
                              setGiven(v, i, k)
                              setAskIdx(null)
                            }}>OK</button>
                            <button className="lnk" onClick={() => setAskIdx(null)}>x</button>
                          </span>
                        ) : (
                          <button className="lnk" onClick={() => {
                            setAskIdx(i); setAskVal(String(g ?? c.n))
                          }}>gave {g}</button>
                        )
                      )}
                    </div>
                  )
                })}
                <div className="row" style={{ marginTop: 10 }}>
                  {!done && <button className="btn" onClick={() => giveAll(v)}>All given · handed over</button>}
                  {done && <button className="lnk" onClick={() => guard('The slip was not reopened', async () => {
                    await db.visits.update(v.id, { dispensedAt: undefined }); onChange()
                  })}>reopen</button>}
                </div>
              </>
            )}
          </div>
        )
      })}

      <p className="hint">
        A slip scanned twice says when it was given rather than raising an alarm: the person
        asking usually lost a box, not their honesty. Paper taken to another shop is that
        shop's sale.
      </p>
    </div>
  )
}
