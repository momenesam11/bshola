import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { bootDatabase } from '../local-backend/schema.mjs'

// 069: a clinic saved a morning booking (number 10) as cancelled and moved it
// to the evening in the same save. It kept its 10 there, so the next evening
// patient got 11 after number 6. A row that moves while off the line now
// leaves its number behind.

let db
const one = async (sql, params) => (await db.query(sql, params)).rows[0]

async function as(role, userId, fn) {
  return db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', $2, true)`, [userId || '', role])
    await tx.exec(`SET LOCAL ROLE ${role}`)
    return fn(tx)
  })
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const hours = (periods) => JSON.stringify(Object.fromEntries(DAYS.map(d => [d, { active: true, periods }])))
const PERIODS = [{ open: '12:00', close: '16:00' }, { open: '18:00', close: '23:00' }]
let n = 0
const phone = () => `2010${String(50000000 + n++)}`

async function clinic(tag) {
  const user = await one(`INSERT INTO auth.users (email) VALUES ($1) RETURNING id`, [`${tag}-${Math.random()}@t.local`])
  const biz = await one(`INSERT INTO businesses (owner_id, name, type, is_active, trial_ends_at, booking_mode, country, working_hours)
    VALUES ($1, $2, 'clinic', true, now() + interval '30 days', 'queue', 'EG', $3::jsonb) RETURNING id`, [user.id, `عيادة ${tag}`, hours(PERIODS)])
  await db.query('DELETE FROM branches WHERE business_id = $1', [biz.id])
  const branch = await one(`INSERT INTO branches (business_id, name, is_main, capacity, schedule_blocks) VALUES ($1,'ف',true,1,'{}'::jsonb) RETURNING id`, [biz.id])
  return { userId: user.id, bizId: biz.id, branchId: branch.id }
}

const TOMORROW = `(now() AT TIME ZONE 'Africa/Cairo')::date + 1`

const visitorBooks = (c, name, time) => as('anon', null, tx => tx.query(
  `INSERT INTO appointments (business_id, branch_id, client_name, client_phone, appointment_date, appointment_time, status)
   VALUES ($1, $2, $3, $4, ${TOMORROW}, $5, 'confirmed')`, [c.bizId, c.branchId, name, phone(), time]))

const clinicBooks = (c, name, time) => as('authenticated', c.userId, async tx => (await tx.query(
  `INSERT INTO appointments (business_id, branch_id, client_name, client_phone, appointment_date, appointment_time, status)
   VALUES ($1, $2, $3, $4, ${TOMORROW}, $5, 'confirmed') RETURNING id`, [c.bizId, c.branchId, name, phone(), time])).rows[0].id)

// What the edit form sends: the whole row, here a new time and a status at once.
const clinicSaves = (c, id, fields) => as('authenticated', c.userId, tx => {
  const keys = Object.keys(fields)
  return tx.query(`UPDATE appointments SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...keys.map(k => fields[k])])
})

const numberOf = async (id) => (await one('SELECT queue_number n, to_char(appointment_time, \'HH24:MI\') t FROM appointments WHERE id = $1', [id]))

beforeAll(async () => { db = await bootDatabase() }, 120000)
afterAll(async () => { await db?.close() })

describe('069 a booking that moves while off the line', () => {
  it('cancelled and moved to the evening in one save: no number there, the next evening patient is 4', async () => {
    const c = await clinic('moved')
    for (const name of ['م1', 'م2', 'م3', 'م4']) await visitorBooks(c, name, '12:00')
    for (const name of ['ع1', 'ع2', 'ع3']) await visitorBooks(c, name, '18:00')
    const id = await clinicBooks(c, 'تجربة', '12:00')
    expect(await numberOf(id)).toEqual({ n: 5, t: '12:00' })

    await clinicSaves(c, id, { appointment_time: '18:00', status: 'cancelled' })
    expect(await numberOf(id)).toEqual({ n: null, t: '18:00' })

    await visitorBooks(c, 'ع4', '18:00')
    const next = await one(`SELECT queue_number n FROM appointments WHERE business_id = $1 AND client_name = 'ع4'`, [c.bizId])
    expect(next.n).toBe(4)
  })

  it('cancelled in its own period keeps its number, and it is not given again', async () => {
    const c = await clinic('stay')
    await visitorBooks(c, 'أحمد', '18:00')
    const id = await clinicBooks(c, 'بسمة', '18:00')
    await clinicSaves(c, id, { status: 'cancelled' })
    expect(await numberOf(id)).toEqual({ n: 2, t: '18:00' })
    await visitorBooks(c, 'جميلة', '18:00')
    expect((await one(`SELECT queue_number n FROM appointments WHERE business_id = $1 AND client_name = 'جميلة'`, [c.bizId])).n).toBe(3)
  })

  it('a done visit moved to another period takes the next number there', async () => {
    const c = await clinic('done')
    await visitorBooks(c, 'ع1', '18:00')
    await visitorBooks(c, 'ع2', '18:00')
    const id = await clinicBooks(c, 'صباح', '12:00')
    await clinicSaves(c, id, { status: 'completed' })
    await clinicSaves(c, id, { appointment_time: '18:00' })
    expect(await numberOf(id)).toEqual({ n: 3, t: '18:00' })
  })

  it('a cancelled booking confirmed again in another period gets a new number', async () => {
    const c = await clinic('back')
    await visitorBooks(c, 'ع1', '18:00')
    const id = await clinicBooks(c, 'صباح', '12:00')
    await clinicSaves(c, id, { appointment_time: '18:00', status: 'cancelled' })
    await clinicSaves(c, id, { status: 'confirmed' })
    expect(await numberOf(id)).toEqual({ n: 2, t: '18:00' })
  })
})
