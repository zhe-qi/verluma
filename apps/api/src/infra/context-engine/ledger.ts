import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

import { BigDecimal } from 'effect'

import {
  modelNames,
  money,
  type CallBudget,
  type Platform,
  type Purpose,
  type TokenUsage,
} from './models.ts'

function amount(cny: string) {
  if (!/^\d{1,8}(?:\.\d{1,16})?$/.test(cny)) {
    throw new Error('金额必须是非负十进制字符串')
  }
  return BigDecimal.scale(BigDecimal.fromStringUnsafe(cny), 8).value
}

/**
 * 单机多进程使用同一持久文件。先提交预留再联网，进程中断或用量缺失均按上界挂账。
 * 多机部署须改用共享事务库实现相同的 CallBudget 接口，禁止按副本重复分配预算。
 */
export function openLedger(path: string, limits: Partial<Record<Platform, string>>) {
  // 权限属于本次打开的连接。另一连接已经建立的预算不能隐式授权本连接。
  const caps = new Map<Platform, bigint>()
  for (const platform of ['deepseek', 'siliconflow'] as const) {
    const value = Object.hasOwn(limits, platform) ? limits[platform] : undefined
    if (value !== undefined) {
      caps.set(platform, amount(value))
    }
  }
  const db = new DatabaseSync(path, { timeout: 5000 })
  function atomic<T>(operation: () => T) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch {
      db.exec('ROLLBACK')
      throw new Error('模型预算不足、暂停或账本不可用')
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS funding (
      platform TEXT PRIMARY KEY, ceiling INTEGER NOT NULL CHECK(ceiling>=0),
      available INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY, platform TEXT NOT NULL REFERENCES funding(platform),
      purpose TEXT NOT NULL, model TEXT NOT NULL,
      started TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reservation INTEGER NOT NULL CHECK(reservation>0), cost INTEGER,
      input INTEGER, cached INTEGER, output INTEGER,
      status INTEGER, state TEXT NOT NULL CHECK(state IN ('reserved','settled','unknown')),
      CHECK(cost IS NULL OR cost BETWEEN 0 AND reservation)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS calls_by_platform ON calls(platform,state);
  `)
  const seed = db.prepare(`INSERT INTO funding(platform,ceiling,available)
    VALUES (?,?,?) ON CONFLICT(platform) DO UPDATE SET
      ceiling=min(ceiling,excluded.ceiling),available=min(available,excluded.ceiling)`)
  atomic(() => {
    for (const [platform, cap] of caps) {
      seed.run(platform, cap, platform === 'deepseek' ? 0n : cap)
    }
  })
  const totals = db.prepare(`SELECT platform,ceiling,available,paused,checked,
      coalesce(sum(cost),0) AS settled,
      coalesce(sum(CASE WHEN cost IS NULL THEN reservation ELSE 0 END),0) AS outstanding
    FROM funding LEFT JOIN calls USING(platform) WHERE platform=? GROUP BY platform`)
  totals.setReadBigInts(true)
  function total(platform: Platform) {
    if (!caps.has(platform)) {
      throw new Error('本连接未授权该模型平台')
    }
    const row = totals.get(platform)
    if (
      !row ||
      typeof row.ceiling !== 'bigint' ||
      typeof row.available !== 'bigint' ||
      typeof row.settled !== 'bigint' ||
      typeof row.outstanding !== 'bigint' ||
      typeof row.checked !== 'bigint'
    ) {
      throw new Error('缺少模型预算记录')
    }
    return {
      platform,
      ceiling: row.ceiling,
      available: row.available,
      settled: row.settled,
      outstanding: row.outstanding,
      paused: row.paused !== 0n,
      remaining: row.available - row.settled - row.outstanding,
      checks: Number(row.checked),
    }
  }
  const begin = db.prepare(`INSERT INTO calls(id,platform,purpose,model,reservation,state)
    VALUES(?,?,?,?,?,'reserved')`)
  const close = db.prepare(`UPDATE calls SET input=?,cached=?,output=?,cost=?,status=?,state=?
    WHERE id=? AND state='reserved'`)
  const reserve: CallBudget['reserve'] = (purpose: Purpose, maximum: bigint) => {
    const platform = purpose === 'generate' ? 'deepseek' : 'siliconflow'
    const id = randomUUID()
    atomic(() => {
      const { remaining, paused } = total(platform)
      if (paused || maximum <= 0n || remaining < maximum) {
        throw new Error('没有可预留的模型额度')
      }
      begin.run(id, platform, purpose, modelNames[purpose], maximum)
    })
    return {
      finish: ({ input, cached, output }: TokenUsage, cost: bigint) =>
        atomic(() => {
          if (
            cost > maximum ||
            cost < 0n ||
            close.run(input, cached, output, cost, 200, 'settled', id).changes !== 1
          ) {
            throw new Error('结算超过预留或回执重复')
          }
        }),
      fail: (status: number, insufficient: boolean) =>
        atomic(() => {
          if (close.run(null, null, null, null, status, 'unknown', id).changes !== 1) {
            throw new Error('失败回执重复')
          }
          if (insufficient) {
            db.prepare('UPDATE funding SET paused=1 WHERE platform=?').run(platform)
          }
        }),
    }
  }
  return {
    reserve,
    /** 不因余额变动扩大原上限，不释放仍无回执的请求。 */
    confirmDeepSeek(cny: string) {
      atomic(() => {
        const prior = total('deepseek')
        const ceiling = prior.checks ? prior.available : prior.ceiling
        db.prepare(`UPDATE funding SET checked=checked+1, available=min(?,?)
          WHERE platform='deepseek'`).run(ceiling, prior.settled + amount(cny))
      })
    },
    report() {
      const platforms = [...caps.keys()].map((platform) => {
        const row = total(platform)
        return {
          platform,
          ceiling: money(row.ceiling),
          available: money(row.available),
          settled: money(row.settled),
          outstanding: money(row.outstanding),
          remaining: money(row.remaining),
          paused: row.paused,
          balanceChecks: row.checks,
        }
      })
      const models = db
        .prepare(`SELECT platform,model,state,count(*) AS requests,
        sum(input) AS input,sum(cached) AS cached,sum(output) AS output,
        sum(coalesce(cost,reservation)) AS units FROM calls WHERE platform IN (?,?)
        GROUP BY platform,model,state ORDER BY platform,model,state`)
        .all(
          caps.has('deepseek') ? 'deepseek' : null,
          caps.has('siliconflow') ? 'siliconflow' : null,
        )
      return { platforms, models }
    },
    close() {
      db.close()
    },
  }
}

export async function readDeepSeekBalance(key: string, signal: AbortSignal): Promise<string> {
  try {
    const response = await fetch('https://api.deepseek.com/user/balance', {
      redirect: 'error',
      signal,
      headers: { Authorization: 'Bearer ' + key },
    })
    if (!response.ok) {
      throw new Error('余额响应失败')
    }
    const data: unknown = await response.json()
    if (
      data &&
      typeof data === 'object' &&
      'is_available' in data &&
      data.is_available === true &&
      'balance_infos' in data &&
      Array.isArray(data.balance_infos)
    ) {
      for (const item of data.balance_infos) {
        if (
          item.currency === 'CNY' &&
          typeof item.total_balance === 'string' &&
          amount(item.total_balance) > 0n
        ) {
          return item.total_balance
        }
      }
    }
  } catch {
    throw new Error('余额不可确认，停止此平台的付费调用')
  }
  throw new Error('没有可用人民币余额')
}
