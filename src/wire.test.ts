import { describe, it, expect } from 'vitest'
import { hostSosReason, hostTests, hostAdvice, knownVital } from './wirepure'
import { labTests, adviceList } from './data/formulary'
import { sosReasons } from './data/sos'

/* The record holder prints its own reviewed Sindhi and never a phone's. These
   tests are that rule: what the host's lists would have built passes, and
   anything else stays off the record. */

describe('the reason on a when-needed line', () => {
  it('keeps a reason on the reviewed list, with the host wording', () => {
    const r = sosReasons[0]
    expect(hostSosReason(r.en)).toEqual({ en: r.en, sd: r.sd })
  })
  it('takes only the English from the wire, so altered Sindhi cannot arrive', () => {
    // the function is never given the phone's Sindhi at all
    expect(hostSosReason.length).toBe(1)
    for (const r of sosReasons) expect(hostSosReason(r.en)?.sd).toBe(r.sd)
  })
  it('drops a reason that is not on the list', () => {
    expect(hostSosReason('for anything at all')).toBeUndefined()
    expect(hostSosReason('')).toBeUndefined()
    expect(hostSosReason(undefined)).toBeUndefined()
    expect(hostSosReason({ en: sosReasons[0].en })).toBeUndefined()
  })
})

describe('lab tests off the wire', () => {
  const t = labTests[0]
  const good = `${t.en}|${t.sd}`
  it('keeps a test exactly as this machine would have stored it', () => {
    expect(hostTests([good])).toEqual([good])
  })
  it('drops a test whose Sindhi was altered', () => {
    expect(hostTests([`${t.en}|${t.sd} x`, good])).toEqual([good])
    expect(hostTests([`${t.en}|`])).toEqual([])
  })
  it('drops an unknown test and anything that is not a string', () => {
    expect(hostTests(['Made up test|x', 7, null, { en: t.en }])).toEqual([])
    expect(hostTests('CBC')).toEqual([])
    expect(hostTests(undefined)).toEqual([])
  })
  it('knows every test on the list', () => {
    const all = labTests.map(x => `${x.en}|${x.sd}`)
    expect(hostTests(all)).toEqual(all.slice(0, 12))
  })
})

describe('advice off the wire', () => {
  const a = adviceList[0]
  const good = `${a.sd}|${a.en}|${a.icon}`
  it('keeps advice exactly as this machine would have stored it', () => {
    expect(hostAdvice([good])).toEqual([good])
  })
  it('drops advice whose Sindhi or icon was altered', () => {
    expect(hostAdvice([`x${a.sd}|${a.en}|${a.icon}`])).toEqual([])
    expect(hostAdvice([`${a.sd}|${a.en}|other`])).toEqual([])
  })
  it('drops unknown advice', () => {
    expect(hostAdvice(['anything|Anything|water'])).toEqual([])
  })
})

describe('vital keys off the wire', () => {
  it('keeps the readings the app defines', () => {
    for (const k of ['bp', 'pulse', 'temp', 'weight', 'spo2', 'rbs', 'urine']) expect(knownVital(k)).toBe(true)
  })
  it('refuses a key no screen has', () => {
    for (const k of ['', 'BP', 'note', 'constructor', '__proto__']) expect(knownVital(k)).toBe(false)
  })
})
