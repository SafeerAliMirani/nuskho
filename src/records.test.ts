import { describe, it, expect } from 'vitest'
import { keepReviewed } from './backup'
import { restoreJump, snapshotsToPrune } from './safety'
import { whyItFailed } from './fail'

/**
 * THE RULES THAT GUARD THE RECORDS, WHERE THEY CAN BE CHECKED WITHOUT A
 * DATABASE.
 *
 * Each of these is the pure decision inside a write that cannot itself be
 * tested here: whose "read and approved" survives a restore, how far the
 * patient numbers jump past an old file, which safety copies are thrown away.
 */

const DAY = 86400000

describe('whose reading of a Sindhi name survives a restore', () => {
  const here = { reg: 'PMC-12345', doctorEn: 'Dr A. Soomro' }

  it('keeps the tick on a file from this same clinic', () => {
    expect(keepReviewed({ ...here }, here, false)).toBe(true)
    // the same clinic, typed with different spacing and capitals
    expect(keepReviewed({ reg: ' pmc-12345 ', doctorEn: 'DR A. SOOMRO' }, here, false)).toBe(true)
  })

  it('drops the tick on a file from another clinic', () => {
    expect(keepReviewed({ reg: 'PMC-99999', doctorEn: 'Dr A. Soomro' }, here, false)).toBe(false)
    expect(keepReviewed({ reg: 'PMC-12345', doctorEn: 'Dr B. Shaikh' }, here, false)).toBe(false)
  })

  it('does not take two empty registration numbers as the same clinic', () => {
    const blank = { reg: '', doctorEn: 'Dr A. Soomro' }
    expect(keepReviewed(blank, blank, false)).toBe(false)
    expect(keepReviewed({ reg: '   ', doctorEn: '' }, { reg: '', doctorEn: '' }, false)).toBe(false)
  })

  it('drops the tick when the file says nothing about whose it is', () => {
    expect(keepReviewed(undefined, here, false)).toBe(false)
    expect(keepReviewed(null, here, false)).toBe(false)
    expect(keepReviewed({ reg: 12345, doctorEn: {} }, here, false)).toBe(false)
  })

  it('keeps it on the first-run import, where the file becomes this machine', () => {
    expect(keepReviewed({ reg: 'PMC-99999', doctorEn: 'Dr B. Shaikh' }, { reg: '', doctorEn: '' }, true)).toBe(true)
  })
})

describe('how far patient numbers jump past a restored file', () => {
  const now = 1_800_000_000_000

  it('jumps a day of numbers for a file made today', () => {
    expect(restoreJump(now - 60_000, now)).toBe(300)
    expect(restoreJump(now - DAY, now)).toBe(300)
  })

  it('never jumps less than the old flat fifty', () => {
    expect(restoreJump(now, now)).toBe(50)
  })

  it('grows with the age of the file, counting a part day as a whole one', () => {
    expect(restoreJump(now - 3 * DAY, now)).toBe(900)
    expect(restoreJump(now - 3 * DAY - 1, now)).toBe(1200)
  })

  it('is capped, so a damaged date cannot burn the number space', () => {
    expect(restoreJump(now - 400 * DAY, now)).toBe(20000)
    expect(restoreJump(1, now)).toBe(20000)
  })

  it('takes a flat thousand when the file has no usable date', () => {
    expect(restoreJump(undefined, now)).toBe(1000)
    expect(restoreJump('yesterday', now)).toBe(1000)
    expect(restoreJump(NaN, now)).toBe(1000)
    expect(restoreJump(0, now)).toBe(1000)
    expect(restoreJump(now + DAY, now)).toBe(1000)
  })
})

describe('which safety copies are thrown away', () => {
  const now = 1_800_000_000_000

  it('throws nothing away until there are more than three', () => {
    expect(snapshotsToPrune([now], now, now)).toEqual([])
    expect(snapshotsToPrune([now - 2 * DAY, now - DAY, now], now, now)).toEqual([])
  })

  it('throws away the oldest beyond three', () => {
    expect(snapshotsToPrune([now - 4 * DAY, now - 3 * DAY, now - 2 * DAY, now - DAY, now], now, now))
      .toEqual([now - 4 * DAY, now - 3 * DAY])
  })

  it('never throws away the copy just taken, even when the clock has fallen back', () => {
    // the clock now reads years before the three copies already kept
    const old = [now + 900 * DAY, now + 901 * DAY, now + 902 * DAY]
    const gone = snapshotsToPrune([now, ...old], now, now)
    expect(gone).not.toContain(now)
    expect(gone).toEqual([now + 900 * DAY])
  })

  it('throws away a copy dated ahead of the clock before an older one', () => {
    const ahead = now + 30 * DAY
    expect(snapshotsToPrune([now - 2 * DAY, now - DAY, now, ahead], now, now)).toEqual([ahead])
  })

  it('does not call a copy a few hours ahead a copy from the future', () => {
    const soon = now + 3600000
    expect(snapshotsToPrune([now - 2 * DAY, now - DAY, now, soon], now, now)).toEqual([now - 2 * DAY])
  })
})

describe('an older copy of the app opening newer records', () => {
  const versionError = () => Object.assign(new Error('The requested version (40) is less than the existing version (50).'), { name: 'VersionError' })

  it('says it is the older copy, that nothing is lost, and where to go', () => {
    const s = whyItFailed(versionError(), 'The patient was not added')
    expect(s.startsWith('The patient was not added')).toBe(true)
    expect(s).toMatch(/older copy of Nuskho/)
    expect(s).toMatch(/Nothing has been lost/)
    expect(s).toMatch(/newer folder/)
    // closing other tabs can never help here, so it must not be offered
    expect(s).not.toMatch(/other Nuskho tab/)
    expect(s).not.toContain('VersionError')
    expect(s).not.toContain('\u2014')
  })

  it('says the same when the error arrives wrapped', () => {
    const e = Object.assign(new Error('Failed to open'), { name: 'OpenFailedError', inner: versionError() })
    expect(whyItFailed(e)).toMatch(/older copy of Nuskho/)
  })

  it('still says close the other tabs for a blocked upgrade', () => {
    const e = Object.assign(new Error('x'), { name: 'UpgradeError' })
    expect(whyItFailed(e)).toMatch(/Close every other Nuskho tab/)
  })
})
