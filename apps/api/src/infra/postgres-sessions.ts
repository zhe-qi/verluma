import { stateOperation, type PostgresState } from './postgres-state.ts'

type PayloadRows = { payload: string }[]
type ReferenceRows = { token: string; expiry: string }[]

interface WriteSession {
  readonly id: string
  readonly userId: string
  readonly token: string
  readonly payload: string
  readonly createdMs: number
  readonly expiresMs: number
  readonly ttl: number
  readonly epoch?: number
  readonly previousId?: string
}

export function postgresSessions(state: PostgresState) {
  const { sql } = state
  const lockKey = (user: string) => 'session:' + user
  const epochKey = (user: string) => 'session-epoch:' + user
  const revokedKey = (user: string) => 'revoked-sessions-before:' + user
  const live = sql`expires_at>clock_timestamp()`
  const payload = (rows: readonly { payload: string }[]) => rows[0]?.payload ?? null
  const refs = (rows: readonly { token: string; expiry: string }[]) =>
    rows.map((r) => ({ token: r.token, expiresAt: Number(r.expiry) }))
  return {
    get: (token: string) =>
      stateOperation(async () =>
        payload(
          await sql<PayloadRows>`select payload from state_sessions where token=${token} and ${live}`,
        ),
      ),
    find: (id: string) =>
      stateOperation(async () =>
        payload(
          await sql<PayloadRows>`select payload from state_sessions where id=${id} and ${live}`,
        ),
      ),
    remove: (token: string) =>
      stateOperation(async () =>
        payload(
          await sql<PayloadRows>`delete from state_sessions where token=${token} and ${live} returning payload`,
        ),
      ),
    removeById: (id: string, user?: string) =>
      stateOperation(async () =>
        payload(
          await sql<PayloadRows>`delete from state_sessions where id=${id} and ${live} ${user === undefined ? sql`` : sql`and user_id=${user}`} returning payload`,
        ),
      ),
    list: (user: string) =>
      stateOperation(
        () =>
          sql<PayloadRows>`select payload from state_sessions where user_id=${user} and ${live}`,
      ),
    refs: (user: string, consume = false) =>
      stateOperation(async () => {
        const fields = sql`token,floor(extract(epoch from expires_at)*1000) as expiry`
        return refs(
          consume
            ? await sql<ReferenceRows>`delete from state_sessions where user_id=${user} and ${live} returning ${fields}`
            : await sql<ReferenceRows>`select ${fields} from state_sessions where user_id=${user} and ${live}`,
        )
      }),
    // 与新建和吊销共用同一用户锁，事务内不执行外部调用。
    bump: (user: string) =>
      stateOperation(() =>
        sql.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtextextended(${lockKey(user)},0))`
          return state.increment(tx, epochKey(user))
        }),
      ),
    revoke: (user: string, keep: string | null, ttl: number) =>
      stateOperation(() =>
        sql.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtextextended(${lockKey(user)},0))`
          await state.increment(tx, epochKey(user))
          if (keep === null) {
            await tx`insert into state_entries as s(key,value,expires_at) values
      (${revokedKey(user)},(floor(extract(epoch from clock_timestamp())*1000)+1)::bigint::text,clock_timestamp()+${ttl}*interval '1 second')
      on conflict(key) do update set value=greatest(s.value::bigint,excluded.value::bigint)::text,expires_at=excluded.expires_at`
          }
          const rows = await tx<
            { id: string }[]
          >`delete from state_sessions where user_id=${user} and id is distinct from ${keep} and expires_at>clock_timestamp() returning id`
          return rows.map((r) => r.id)
        }),
      ),
    write: (s: WriteSession) =>
      stateOperation(() =>
        sql.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtextextended(${lockKey(s.userId)},0))`
          const [row] =
            await tx`select coalesce((select value::bigint from state_entries where key=${epochKey(s.userId)}),0) as generation,
     coalesce((select value::bigint from state_entries where key=${revokedKey(s.userId)} and (expires_at is null or expires_at>clock_timestamp())),0) as cutoff,
     extract(epoch from clock_timestamp())*1000 as millis`
          if (s.createdMs < Number(row!.cutoff) || s.expiresMs <= Number(row!.millis)) {
            return false
          }
          const expiry = tx`least(to_timestamp(${s.expiresMs}::double precision/1000),clock_timestamp()+${s.ttl}*interval '1 second')`
          if (s.epoch !== undefined) {
            if (Number(row!.generation) !== s.epoch) {
              return false
            }
            // 单独踢出不推进用户代次。确认两步验证时必须锁定仍在线的原会话。
            if (s.previousId) {
              const current =
                await tx`select id from state_sessions where id=${s.previousId} and user_id=${s.userId} and ${live} for update`
              if (!current.length) {
                return false
              }
            }
            const inserted =
              await tx`insert into state_sessions(id,user_id,token,payload,expires_at)
       values (${s.id},${s.userId},${s.token},${s.payload},${expiry}) on conflict do nothing returning id`
            if (inserted.length && s.previousId) {
              await tx`delete from state_sessions where id=${s.previousId} and user_id=${s.userId}`
            }
            return inserted.length === 1
          }
          return (
            (
              await tx`update state_sessions set expires_at=${expiry},
       payload=case when public_key is not null or payload::jsonb#>>'{session,deviceBound}'='true'
       then jsonb_set(${s.payload}::text::jsonb,'{session,deviceBound}','true')::text else ${s.payload} end
       where id=${s.id} and user_id=${s.userId} and token=${s.token} and expires_at>clock_timestamp() returning id`
            ).length === 1
          )
        }),
      ),
    bind: (id: string, key: string) =>
      stateOperation(
        async () =>
          (
            await sql`update state_sessions set public_key=${key},
    payload=jsonb_set(payload::jsonb,'{session,deviceBound}','true')::text
    where id=${id} and public_key is null and ${live} returning id`
          ).length === 1,
      ),
    binding: (id: string) =>
      stateOperation(async () => {
        const [row] =
          await sql`select public_key,refresh_slot from state_sessions where id=${id} and public_key is not null and ${live}`
        return row
          ? { publicKey: String(row.public_key), refreshSlot: Number(row.refresh_slot) }
          : null
      }),
    advance: (id: string, slot: number) =>
      stateOperation(
        async () =>
          (
            await sql`update state_sessions set refresh_slot=${slot}
    where id=${id} and public_key is not null and refresh_slot<${slot} and ${live} returning id`
          ).length === 1,
      ),
  }
}
