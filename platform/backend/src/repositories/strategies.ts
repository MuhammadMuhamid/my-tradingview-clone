import { query } from "../db/pool";
import type { Interval } from "../types/market";
import type {
  StrategyParams,
  StrategyRow,
  StrategyConfigRow,
} from "../types/strategy";

interface DbStrategy {
  id: number;
  key: string;
  name: string;
  description: string | null;
  pine_source: string | null;
}

interface DbConfig {
  id: string;
  strategy_id: number;
  name: string;
  symbol: string | null;
  timeframe: Interval;
  params: StrategyParams;
  is_default: boolean;
  created_at: Date;
  updated_at: Date;
  import_source?: { sourceLabel?: unknown } | null;
}

function toStrategy(r: DbStrategy): StrategyRow {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    pineSource: r.pine_source,
  };
}

function toConfig(r: DbConfig): StrategyConfigRow {
  return {
    id: r.id,
    strategyId: r.strategy_id,
    name: r.name,
    symbol: r.symbol,
    timeframe: r.timeframe,
    params: r.params,
    isDefault: r.is_default,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    // OWNER17:SHARE-02: the "Imported" badge (present only on an adopted copy).
    ...(r.import_source ? { importedFrom: String(r.import_source.sourceLabel ?? "another account").slice(0, 60) } : {}),
  };
}

export async function listStrategies(): Promise<StrategyRow[]> {
  const { rows } = await query<DbStrategy>(
    "SELECT * FROM strategies ORDER BY id"
  );
  return rows.map(toStrategy);
}

export async function getStrategyByKey(key: string): Promise<StrategyRow | null> {
  const { rows } = await query<DbStrategy>(
    "SELECT * FROM strategies WHERE key = $1",
    [key]
  );
  return rows[0] ? toStrategy(rows[0]) : null;
}

export async function getStrategyById(id: number): Promise<StrategyRow | null> {
  const { rows } = await query<DbStrategy>(
    "SELECT * FROM strategies WHERE id = $1",
    [id]
  );
  return rows[0] ? toStrategy(rows[0]) : null;
}

/*
 * OWNER17:ACCT-A: a saved config belongs to the account that saved it
 * (`strategy_configs.owner_user_id`, migration 083). Every read and write is
 * scoped by that owner; another account's config reads as missing. The
 * strategy catalog above is installation-wide and read-only.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function listConfigs(ownerUserId: string, strategyId?: number): Promise<StrategyConfigRow[]> {
  const { rows } = strategyId
    ? await query<DbConfig>(
        "SELECT * FROM strategy_configs WHERE owner_user_id = $1 AND strategy_id = $2 ORDER BY name",
        [ownerUserId, strategyId]
      )
    : await query<DbConfig>("SELECT * FROM strategy_configs WHERE owner_user_id = $1 ORDER BY name", [ownerUserId]);
  return rows.map(toConfig);
}

/** The owner's config, or null — for another account's id too. */
export async function getConfig(id: string, ownerUserId: string): Promise<StrategyConfigRow | null> {
  if (!UUID.test(id)) return null;
  const { rows } = await query<DbConfig>(
    "SELECT * FROM strategy_configs WHERE id = $1 AND owner_user_id = $2",
    [id, ownerUserId]
  );
  return rows[0] ? toConfig(rows[0]) : null;
}

export async function createConfig(input: {
  ownerUserId: string;
  strategyId: number;
  name: string;
  symbol?: string;
  timeframe: Interval;
  params: StrategyParams;
  isDefault?: boolean;
}): Promise<StrategyConfigRow> {
  const { rows } = await query<DbConfig>(
    `INSERT INTO strategy_configs (strategy_id, name, symbol, timeframe, params, is_default, owner_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [
      input.strategyId,
      input.name,
      input.symbol ?? null,
      input.timeframe,
      JSON.stringify(input.params),
      input.isDefault ?? false,
      input.ownerUserId,
    ]
  );
  return toConfig(rows[0]!);
}

export async function updateConfig(
  id: string,
  ownerUserId: string,
  patch: {
    name?: string;
    symbol?: string | null;
    timeframe?: Interval;
    params?: StrategyParams;
    isDefault?: boolean;
  }
): Promise<StrategyConfigRow | null> {
  if (!UUID.test(id)) return null;
  const sets: string[] = [];
  const params: unknown[] = [id, ownerUserId];
  const push = (sql: string, v: unknown) => {
    params.push(v);
    sets.push(`${sql} = $${params.length}`);
  };
  if (patch.name !== undefined) push("name", patch.name);
  if (patch.symbol !== undefined) push("symbol", patch.symbol);
  if (patch.timeframe !== undefined) push("timeframe", patch.timeframe);
  if (patch.params !== undefined) push("params", JSON.stringify(patch.params));
  if (patch.isDefault !== undefined) push("is_default", patch.isDefault);
  if (sets.length === 0) return getConfig(id, ownerUserId);

  const { rows } = await query<DbConfig>(
    `UPDATE strategy_configs SET ${sets.join(", ")}, updated_at = now()
     WHERE id = $1 AND owner_user_id = $2 RETURNING *`,
    params
  );
  return rows[0] ? toConfig(rows[0]) : null;
}

export async function deleteConfig(id: string, ownerUserId: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const res = await query("DELETE FROM strategy_configs WHERE id = $1 AND owner_user_id = $2", [id, ownerUserId]);
  return (res.rowCount ?? 0) > 0;
}
