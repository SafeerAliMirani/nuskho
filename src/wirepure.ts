import { labTests, adviceList } from './data/formulary'
import { sosReasons } from './data/sos'
import { vitalDef } from './data/vitals'

/**
 * WHAT A PHONE MAY PUT ON PAPER, DECIDED BY THE RECORD HOLDER'S OWN LISTS.
 *
 * The oldest rule of this project is that no Sindhi is printed that was not
 * reviewed. A doctor's phone sends back the strings it was showing, and those
 * strings carry Sindhi: the reason on a when-needed line, each lab test, each
 * line of advice. A phone running a cached build from last month, or a client
 * somebody has tampered with, would otherwise put its own wording on a slip
 * that carries this clinic's name.
 *
 * So the record holder never stores Sindhi off the wire. It recognises what
 * the phone means by the exact string its own lists would have produced, and
 * writes its own copy. Anything it does not recognise is left off, which the
 * doctor sees on the screen before he prints.
 *
 * These are pure functions over the data files, kept out of building.ts so
 * they can be tested without a database.
 */

/** The reviewed reason whose English is exactly this, with the record
 *  holder's own Sindhi. Nothing when the English is not on the list. */
export function hostSosReason(en: unknown): { en: string; sd: string } | undefined {
  if (typeof en !== 'string') return undefined
  const r = sosReasons.find(x => x.en === en)
  return r ? { en: r.en, sd: r.sd } : undefined
}

/** The stored form of a lab test, built the way the prescribing screens build
 *  it: English, a bar, Sindhi. */
const TESTS = new Set(labTests.map(t => `${t.en}|${t.sd}`))
/** The stored form of a line of advice: Sindhi, English, the icon name. */
const ADVICE = new Set(adviceList.map(a => `${a.sd}|${a.en}|${a.icon}`))

const known = (x: unknown, ok: Set<string>, n: number): string[] =>
  Array.isArray(x)
    ? x.filter((t): t is string => typeof t === 'string' && ok.has(t)).slice(0, n)
    : []

/** Only the tests this machine itself offers, whole string for whole string. */
export const hostTests = (x: unknown): string[] => known(x, TESTS, 12)

/** Only the advice this machine itself offers, whole string for whole string. */
export const hostAdvice = (x: unknown): string[] => known(x, ADVICE, 8)

/** A reading this app knows how to print and to check. Any other key off the
 *  wire is a box no screen has, so it is not stored. */
export const knownVital = (key: string): boolean => !!vitalDef(key)
