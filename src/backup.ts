import { db } from './db'
import { profile, saveProfile, adminBlob, restoreAdminBlob, type Profile } from './profile'
import { doctorsBlob, restoreDoctorsBlob } from './doctors'
import { paper, setPaper, type Paper } from './paper'
import { bumpHighWaterPastRestore, noteExported, noteToken, CLINIC_DAY_SHIFT } from './safety'
import { isDemo } from './version'
import { doseSdFor } from './data/forms'
import type { Drug, Patient, Visit, RxSet } from './types'

/**
 * Moving a clinic to another machine, and getting the records back after one
 * dies.
 *
 * Everything this app knows lives in one browser on one device. That is what
 * makes it work with no internet, and it is also the whole risk: a stolen
 * laptop, a reinstalled Windows or a cleared browser takes the lot. So there
 * are two files, and they are deliberately different things.
 *
 *   SETUP   — who the doctor is, what he prints on, and his medicine list.
 *             No patients. Safe to email, safe to keep on a pen drive, safe to
 *             carry to his tablet or a new PC. This is the one to hand over.
 *
 *   FULL    — the same plus every patient and every prescription.
 *             This is medical records. It never leaves the clinic, it is not
 *             emailed, and it is not ours.
 */
const MAGIC = 'nuskho.backup'
const VERSION = 1

export type SetupFile = {
  magic: typeof MAGIC
  version: number
  kind: 'setup' | 'full'
  at: number
  profile: Profile
  paper: Paper
  drugs: Drug[]
  patients?: Patient[]
  visits?: Visit[]
  /** the medicine sets the doctor built himself. They are his shorthand for
   *  how he practises, and losing them to a disk death costs him evenings. */
  sets?: RxSet[]
  /** the Nuskho passphrase hash, so the lock survives the move to a new machine */
  admin?: string | null
  /** the building's additional doctors — identity on printed slips, exactly
   *  like the profile, so the setup file carries them the same way */
  doctors?: string | null
}

export async function makeBackup(kind: 'setup' | 'full'): Promise<SetupFile> {
  /* ONE MOMENT, NOT FOUR.
     The tables were read with separate awaits. A patient added from a phone
     between two of them put a visit in the file whose patient was not in it,
     and restore then writes a prescription with nobody behind it. One
     read-only transaction sees every table as it stood at the same instant. */
  const full = kind === 'full'
  const t = await db.transaction('r', db.drugs, db.patients, db.visits, db.sets, async () => ({
    drugs: await db.drugs.toArray(),
    patients: full ? await db.patients.toArray() : undefined,
    visits: full ? await db.visits.toArray() : undefined,
    sets: full ? await db.sets.toArray() : undefined,
  }))
  const out: SetupFile = {
    magic: MAGIC, version: VERSION, kind, at: Date.now(),
    profile: profile(), paper: paper(),
    drugs: t.drugs,
    admin: adminBlob(),
    doctors: doctorsBlob(),
  }
  if (full) {
    out.patients = t.patients
    out.visits = t.visits
    out.sets = t.sets
  }
  return out
}

export function backupFilename(kind: 'setup' | 'full', p = profile()): string {
  const who = (p.doctorEn || 'clinic').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase()
  const d = new Date()
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return `nuskho-${kind}-${who}-${stamp}.json`
}

/**
 * THE PRACTICE COPY CANNOT EXPORT. THIS IS THE DOOR THAT HAD TO BE SHUT.
 *
 * The watermark stops a demo slip being used as a prescription, and the
 * separate database stops demo patients appearing in a real clinic by
 * accident. This closes the third and least obvious route: somebody works in
 * the demo for a fortnight, decides to go properly, and exports the lot into
 * the real install. Everything about those records is untrustworthy — half
 * typed to see what happens, Sindhi never reviewed by a person, numbers issued
 * by a copy of the app that has since been rebuilt four times — and once they
 * are in the clinic database nothing distinguishes them from real ones.
 *
 * Retyping three patients costs an afternoon. A clinic that cannot tell which
 * of its records are real costs the practice.
 *
 * Moving a MEDICINE LIST out of the demo would be harmless and is worth
 * building when somebody asks; moving patients never is.
 */
export class DemoRefusal extends Error {
  constructor() {
    // Said to a person now, not only thrown: the Backup screen used to swallow
    // this and leave the button looking like it had worked. So it obeys the
    // same rule as everything else Nuskho says out loud, and carries no dash.
    super('This is a practice copy, so it cannot save records to a file. Set the clinic up first.')
    this.name = 'DemoRefusal'
  }
}

/**
 * WHAT ACTUALLY HAPPENED WHEN THE BUTTON WAS PRESSED.
 *
 * `saved` is whether a file reached the drive. `sure` is whether this app has
 * any right to say so.
 *
 * That second field exists because of a real and quiet failure: the old code
 * clicked a hidden link and then marked the clinic as backed up, one line
 * later, unconditionally. A person who opened the Save dialog and pressed
 * Cancel silenced the "no backup in 9 days" reminder for another nine days.
 * The one machine holding every record in the practice then went a fortnight
 * with nothing off it, while the screen said everything was fine. That is the
 * exact shape of a bug that costs a clinic its records: not a crash, a
 * reassurance that was not earned.
 */
export type SaveResult =
  | { saved: true; sure: true; name: string }
  | { saved: false; sure: true }
  | { saved: true; sure: false; name: string }

/**
 * Save a backup to a file the person chooses.
 *
 * On the clinic's own machine — Windows, Chrome or Edge — this opens a real
 * Save dialog, waits for it, and knows the answer. He picks the pen drive by
 * name, and a Cancel is a Cancel.
 *
 * Everywhere else it falls back to the hidden link, which cannot report
 * anything at all. In that case `sure` is false and the CALLER must ask him,
 * because a browser that cannot tell the truth is not a licence for this app to
 * make one up.
 */
export async function downloadBackup(kind: 'setup' | 'full'): Promise<SaveResult> {
  if (isDemo) throw new DemoRefusal()
  const name = backupFilename(kind)
  /**
   * THE DIALOG IS ASKED FOR FIRST, AND THE RECORDS ARE GATHERED AFTERWARDS.
   *
   * A browser will only open a Save dialog while it can still see the click
   * that asked for one, and it stops seeing it a few seconds later. This used
   * to read the entire database before asking, which is fine in a clinic three
   * weeks old and is not fine in one with a year of patients in it: by the time
   * the dialog was asked for, the click had expired, Chrome refused, and the
   * code fell through to the hidden link. The file then went quietly to
   * Downloads instead of the pen drive he was holding, and the screen could
   * only say it did not know where it had gone.
   *
   * The clinic that most needs its backup to reach the pen drive is the one
   * with the most records in it, so the order mattered exactly backwards.
   */
  const w = await openSave(name)
  const text = JSON.stringify(await makeBackup(kind), null, 2)
  return await w(text)
}

/**
 * Ask for the Save dialog now, and come back with something that writes.
 *
 * Split out of `saveText` so a caller with a lot of data to gather can ask
 * while the click is still fresh, and gather afterwards. A caller with the text
 * already in hand does not need to care and uses `saveText`.
 */
async function openSave(name: string): Promise<(text: string) => Promise<SaveResult>> {
  const picker = (window as unknown as {
    showSaveFilePicker?: (o: unknown) => Promise<{
      createWritable: () => Promise<{ write: (d: unknown) => Promise<void>; close: () => Promise<void> }>
    }>
  }).showSaveFilePicker

  if (picker) {
    try {
      const handle = await picker({
        suggestedName: name,
        types: [{ description: 'Nuskho backup', accept: { 'application/json': ['.json'] } }],
      })
      return async (text: string) => {
        const w = await handle.createWritable()
        await w.write(new Blob([text], { type: 'application/json' }))
        await w.close()
        noteExported()
        return { saved: true, sure: true, name }
      }
    } catch (e) {
      // He pressed Cancel. Nothing was written and nothing is marked, and the
      // answer must not be the link: that would save a file he just refused.
      if ((e as { name?: string })?.name === 'AbortError') return async () => ({ saved: false, sure: true })
      // Anything else (a picker the browser would not open, a drive that
      // vanished) falls through to the link, which at least tries.
    }
  }

  return async (text: string) => {
    const blob = new Blob([text], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = name
    // IN the document, not detached: WebKit is entitled to ignore a synthetic
    // click on an element that is not on the page, and on an iPad that meant
    // no file was ever created while the screen honestly asked "did it save?"
    // about a save that never started.
    document.body.appendChild(a)
    a.click()
    a.remove()
    // A full minute, not four seconds. iOS puts a confirmation sheet between
    // the click and the download, and the careful person who reads that sheet
    // took longer than the old timer, so the URL was already dead when they
    // tapped Download. The one careful person must not be the one who loses
    // the backup.
    setTimeout(() => URL.revokeObjectURL(a.href), 60000)
    // Deliberately NOT noteExported(). This path genuinely does not know.
    return { saved: true, sure: false, name }
  }
}

/** The same save, for any text this app produces. */
export async function saveText(text: string, name: string): Promise<SaveResult> {
  return (await openSave(name))(text)
}

export type RestoreReport = {
  kind: 'setup' | 'full'
  drugs: number
  patients: number
  visits: number
  skipped: number
  /** patients left out because their printed number already belongs to
   *  someone else on this machine */
  numberClashes?: number
  /** medicines whose Sindhi name arrived marked as read by another clinic and
   *  was sent back to this clinic's "Sindhi names to read" list */
  sindhiToRead?: number
}

/**
 * WHOSE READING COUNTS.
 *
 * `sdReviewed` means a person in THIS clinic read the Sindhi name. A file from
 * another clinic carries that clinic's tick, and writing it in as it came put
 * Sindhi on this clinic's slips that nobody here had ever seen. So the tick
 * survives a restore only when the file is this clinic's own: the first-run
 * import that takes the file's identity as its own, or a file whose
 * registration number and doctor name are the ones already on this machine.
 * A file with no registration number proves nothing about whose it is.
 */
export function keepReviewed(
  file: { reg?: unknown; doctorEn?: unknown } | null | undefined,
  local: { reg?: unknown; doctorEn?: unknown } | null | undefined,
  takeIdentity: boolean,
): boolean {
  if (takeIdentity) return true
  const fold = (x: unknown) => (typeof x === 'string' ? x : '').trim().toLowerCase()
  const reg = fold(file?.reg)
  return reg !== '' && reg === fold(local?.reg) && fold(file?.doctorEn) === fold(local?.doctorEn)
}

export function readBackup(text: string): SetupFile {
  const f = JSON.parse(text)
  if (f?.magic !== MAGIC) throw new Error('That is not a Nuskho setup file.')
  // a missing or non-numeric version is a damaged file, not a newer one, and
  // being told to upgrade when the file is simply broken sends the clinic
  // looking for an update that does not exist
  if (typeof f.version !== 'number')
    throw new Error('That file is damaged: it does not say which version of Nuskho made it. Nothing was changed.')
  if (f.version > VERSION)
    throw new Error('That file was made by a newer version of Nuskho.')
  /**
   * THE SHAPE IS CHECKED BEFORE ANYTHING IS WRITTEN.
   *
   * `magic` and `version` said the file was ours; nothing said its rows were
   * whole. A visit whose `lines` was not an array went straight into the
   * table and from then on every count, every day summary and the print path
   * threw on it, permanently, with no way to find which row. doctors.ts
   * validates its own blob for exactly this reason; the three big tables did
   * not. A file that fails here writes nothing.
   */
  const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
  const bad = (what: string) => new Error(`That file is damaged: ${what}. Nothing was changed.`)
  for (const key of ['drugs', 'patients', 'visits', 'sets'] as const) {
    if (f[key] !== undefined && !Array.isArray(f[key])) throw bad(`${key} is not a list`)
  }
  for (const d of f.drugs ?? []) {
    if (!isObj(d) || typeof d.id !== 'string' || typeof d.brand !== 'string') throw bad('a medicine has no id or name')
  }
  for (const p of f.patients ?? []) {
    if (!isObj(p) || typeof p.id !== 'string' || typeof p.name !== 'string'
        || typeof p.num !== 'number' || !Number.isFinite(p.num) || p.num <= 0
        // a fractional number is not a card anybody can hand over, and it
        // would go on to feed the counter
        || !Number.isInteger(p.num)) throw bad('a patient has no id, name or number')
  }
  for (const v of f.visits ?? []) {
    if (!isObj(v) || typeof v.id !== 'string' || typeof v.patientId !== 'string'
        || !Array.isArray(v.lines) || typeof v.createdAt !== 'number') throw bad('a visit has no id, patient, lines or date')
    for (const l of v.lines) {
      if (!isObj(l) || typeof l.drugId !== 'string' || !isObj(l.dose)) throw bad('a prescription line has no medicine or dose')
    }
  }
  for (const st of f.sets ?? []) {
    if (!isObj(st) || typeof st.id !== 'string' || !Array.isArray(st.lines)) throw bad('a set has no id or lines')
  }
  return f as SetupFile
}

/**
 * Restore onto this machine.
 *
 * Adds, never replaces: a medicine or patient that already exists here is left
 * exactly as it is. Restoring the same file twice must not double the list, and
 * must never overwrite something this clinic has since corrected.
 */
export async function restore(f: SetupFile, takeIdentity = false, ownCopy = false): Promise<RestoreReport> {
  const rep: RestoreReport = { kind: f.kind, drugs: 0, patients: 0, visits: 0, skipped: 0 }
  // Asked before identity moves below, so it compares the file with what this
  // machine was, not with what the file is about to make it.
  // ownCopy: the nightly copy this very machine made of itself. It never left
  // the building, so its ticks are this clinic's own whatever the profile says.
  const sameClinic = keepReviewed(f.profile, profile(), takeIdentity || ownCopy)
  let toRead = 0

  /**
   * WHOSE NAME IS ON THE PRESCRIPTION.
   *
   * This used to overwrite the doctor's name, degrees, PMC registration number
   * and logo from whatever file was handed to it, from a tab any clinic user can
   * reach. Those are exactly the fields the admin passphrase exists to protect,
   * so the lock was bypassable by anyone holding a JSON file — and the field it
   * rewrote is the one that legally identifies who prescribed.
   *
   * It also replaced the admin hash, which locks admin out permanently on this
   * machine if you do not know the passphrase in the file, with the only escape
   * sitting behind that same lock.
   *
   * So identity now only moves when the caller explicitly asks for it, which is
   * the first-run wizard setting up a second machine for the same doctor, and
   * never the Restore button in a running clinic.
   */
  if (takeIdentity) {
    saveProfile({ ...f.profile, ready: true })
    setPaper(f.paper)
    restoreAdminBlob(f.admin)
    // the other rooms' doctors are identity too, and move under the same rule
    restoreDoctorsBlob(f.doctors)
  }

  /* AND WHEN A MEDICINE IS SKIPPED, WHAT POINTED AT IT HAS TO BE RE-AIMED.
     The dedupe keeps the local row and drops the file's — correct — but the
     file's sets and visits still name the file's drugId, which now exists
     nowhere. Compose.tsx filters a saved set by `drugs[l.drugId]`, silently,
     so the doctor taps a set he has used for a year and gets two medicines out
     of three with nothing on screen to say why. `remap` carries the file's id
     to the id this machine kept, and every restored line is re-aimed through
     it below. */
  const remap = new Map<string, string>()
  const have = new Map((await db.drugs.toArray())
    .map(d => [`${d.brand} ${d.strength}`.toLowerCase().replace(/[^a-z0-9]/g, ''), d.id] as const))
  for (const d of f.drugs ?? []) {
    /* HIS OWN ROW WINS, AND IT IS CHECKED BY ID FIRST.
       The name key alone could not see it: a file holding X as "AUGMENTIN
       375" restored onto a machine where X has since been corrected to 625
       missed the key — the local row is filed under the corrected name — and
       `put` rewrote his correction back to 375, silently, on a medicine that
       then prints. "Adds, never replaces" is the rule at the top of this
       function; this is what makes it true. */
    if (await db.drugs.get(d.id)) { rep.skipped++; continue }
    const k = `${d.brand} ${d.strength}`.toLowerCase().replace(/[^a-z0-9]/g, '')
    const kept = have.get(k)
    if (kept) { rep.skipped++; if (kept !== d.id) remap.set(d.id, kept); continue }
    have.set(k, d.id)
    /* ANOTHER CLINIC'S "READ AND APPROVED" IS NOT THIS CLINIC'S.
       See keepReviewed. A name that loses its tick goes to the "Sindhi names
       to read" list and prints English until somebody here reads it. The dose
       word is set the way every in-app writer sets it, from the reviewed word
       for the form, so a file cannot carry in a unit word nobody read either.
       Restored VISITS are not touched: their frozen lines are a record of what
       was printed, and that must keep saying what the paper says. */
    const strip = d.sdReviewed === true && !sameClinic
    if (strip && (d.sd ?? '') !== '') toRead++
    await db.drugs.put({ ...d, ...(strip ? { sdReviewed: false } : {}), unitSd: doseSdFor(d.form) })
    rep.drugs++
  }
  rep.sindhiToRead = toRead

  /* ONE NUMBER, ONE PERSON, EVEN ACROSS A RESTORE.
     The dedupe was by id alone. A file from another install, or from before
     a factory reset, carries patients whose printed numbers this machine has
     since issued to other people; putting them in gave two people one number,
     and the number is what a returning patient hands over. A number already
     held here by a DIFFERENT id is skipped, and reported. */
  const numHeld = new Map((await db.patients.toArray()).map(p => [p.num, p.id]))
  /* THE COUNTER IS JUMPED FIRST, BEFORE A SINGLE ROW GOES IN.
     It used to be bumped after the loop. The loop awaits once per patient, so
     on a year of records it runs for seconds — and a walk-in registered at the
     desk during those seconds took the next number from a counter that had not
     moved yet, while the file was still to insert that same number. Two people
     then hold one card, and `findByCode` returns whichever Dexie reaches
     first: one patient's history, allergies and all, opened under another
     person's number. A gap in the numbering costs nothing; this costs the
     worst thing in the app. */
  const top = Math.max(0, ...(f.patients ?? []).map(p => p.num || 0))
  if (top) bumpHighWaterPastRestore(top, f.at)
  let clashes = 0
  /* A PATIENT WHO IS NOT RESTORED HAS NO VISITS TO RESTORE.
     The visit loop below wrote every visit in the file, including the visits
     of a patient skipped for a number clash. They landed pointing at a
     patientId that does not exist here: unreachable from any search or card
     number, counted in the report as restored, and sitting in day and token
     lists as prescriptions with nobody behind them. The report said
     "visits restored: 3" and the desk had no way to know. */
  const ownerless = new Set<string>()
  for (const p of f.patients ?? []) {
    if (await db.patients.get(p.id)) { rep.skipped++; continue }
    // the snapshot was taken before the first await, so it is already old;
    // the live table is what decides whether this number is spoken for
    const holder = numHeld.get(p.num)
      ?? (await db.patients.where('num').equals(p.num).first())?.id
    if (holder && holder !== p.id) { rep.skipped++; clashes++; ownerless.add(p.id); continue }
    await db.patients.put(p)
    numHeld.set(p.num, p.id)
    rep.patients++
  }
  rep.numberClashes = clashes
  /** A line that named a medicine this machine kept under its own id. A frozen
   *  line keeps its snap either way, so the paper it already printed is not
   *  touched; this only decides what the picker and the sets can still find. */
  const reaim = <T extends { drugId: string }>(l: T): T =>
    remap.has(l.drugId) ? { ...l, drugId: remap.get(l.drugId)! } : l

  for (const v of f.visits ?? []) {
    if (ownerless.has(v.patientId)) { rep.skipped++; continue }
    if (await db.visits.get(v.id)) { rep.skipped++; continue }
    await db.visits.put(remap.size ? { ...v, lines: v.lines.map(reaim) } : v)
    rep.visits++
  }
  for (const st of f.sets ?? []) {
    if (await db.sets.get(st.id)) { rep.skipped++; continue }
    await db.sets.put(remap.size ? { ...st, lines: st.lines.map(reaim) } : st)
  }

  // Tokens from TODAY's restored visits may already be on thermal receipts in
  // the waiting room — the lunchtime-backup-onto-a-replacement-machine case.
  // Jump each room's counter clear of them, exactly as the patient numbers
  // were jumped above; a gap in this evening's numbering costs nothing.
  const dayStart = Date.now() - CLINIC_DAY_SHIFT
  const todayStart = new Date(new Date(dayStart).toDateString()).getTime() + CLINIC_DAY_SHIFT
  const perDoc = new Map<string | undefined, number>()
  for (const v of f.visits ?? []) {
    if (v.createdAt < todayStart) continue
    const k = v.doctorId
    perDoc.set(k, Math.max(perDoc.get(k) ?? 0, v.token || 0))
  }
  const SAFE = 20
  for (const [docId, top] of perDoc) {
    if (top > 0) {
      noteToken(top + SAFE, undefined, docId)
      if (docId) noteToken(top + SAFE)   // the global counter must clear it too
    }
  }
  return rep
}

/** Read a chosen file as text. */
export function readFile(f: File): Promise<string> {
  return new Promise((res, rej) => {
    const fr = new FileReader()
    fr.onerror = () => rej(new Error('The file could not be read.'))
    fr.onload = () => res(String(fr.result))
    fr.readAsText(f)
  })
}
