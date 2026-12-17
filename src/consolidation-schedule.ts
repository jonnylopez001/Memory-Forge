/**
 * Host wiring for scheduled consolidation: the managed cron job and the
 * per-agent state file (transcript checkpoints + last run summary).
 *
 * The host only lets a plugin call `runtime.subagent.complete` inside a
 * Gateway-bound invocation, so the schedule is a host cron job whose
 * isolated agent turn carries a trigger token; the `before_agent_reply`
 * hook recognizes it and runs consolidation in place of a model reply.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

import type { PluginConfig } from "./config.js";
import { CONSOLIDATION_TRIGGER_TOKEN, type ConsolidationState, type ConsolidationStateStore } from "./consolidation.js";

export const CONSOLIDATION_DECLARATION_KEY = "memory-qdrant-forge:consolidation";
export const CONSOLIDATION_CRON_NAME = "Memory Forge Consolidation";
const CONSOLIDATION_CRON_TAG = "[managed-by=memory-qdrant-forge.consolidation]";

type CronJob = {
  id: string;
  declarationKey?: string;
  name?: string;
  description?: string;
  schedule?: { kind?: string; expr?: string; tz?: string };
  sessionTarget?: string;
  wakeMode?: string;
  payload?: { kind?: string; message?: string; lightContext?: boolean };
  delivery?: { mode?: string };
};

type CronJobCreate = {
  declarationKey: string;
  name: string;
  description: string;
  enabled: boolean;
  schedule: { kind: "cron"; expr: string; tz?: string };
  sessionTarget: "isolated";
  wakeMode: "now";
  payload: { kind: "agentTurn"; message: string; lightContext: boolean };
  delivery: { mode: "none" };
};

export type CronServiceLike = {
  list(opts?: { includeDisabled?: boolean }): Promise<CronJob[]>;
  add(input: CronJobCreate): Promise<unknown>;
  update(id: string, patch: Partial<Omit<CronJobCreate, "declarationKey" | "enabled">>): Promise<unknown>;
  remove(id: string): Promise<{ removed?: boolean }>;
};

export type ReconcileStatus = "unavailable" | "disabled" | "owner-required" | "added" | "updated" | "noop";

type Logger = { info?: (message: string) => void; warn?: (message: string) => void };

function desiredJob(cfg: PluginConfig["consolidation"]): CronJobCreate {
  return {
    declarationKey: CONSOLIDATION_DECLARATION_KEY,
    name: CONSOLIDATION_CRON_NAME,
    description: `${CONSOLIDATION_CRON_TAG} Distill episodes and owner transcript turns into durable Memory Forge records.`,
    enabled: true,
    schedule: { kind: "cron", expr: cfg.schedule, ...(cfg.timezone ? { tz: cfg.timezone } : {}) },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: CONSOLIDATION_TRIGGER_TOKEN, lightContext: true },
    delivery: { mode: "none" },
  };
}

/** Converge the host cron store on exactly one managed job (or none when disabled). */
export async function reconcileConsolidationCron(
  cron: CronServiceLike | null | undefined,
  cfg: PluginConfig["consolidation"],
  logger: Logger,
): Promise<ReconcileStatus> {
  if (!cron) return "unavailable";
  const managed = (await cron.list({ includeDisabled: true }))
    .filter((job) => job.declarationKey === CONSOLIDATION_DECLARATION_KEY);

  if (!cfg.enabled) {
    for (const job of managed) await cron.remove(job.id);
    if (managed.length > 0) logger.info?.(`removed ${managed.length} managed consolidation cron job(s)`);
    return "disabled";
  }

  const desired = desiredJob(cfg);
  const [primary, ...duplicates] = managed;
  if (!primary) {
    try {
      await cron.add(desired);
    } catch (err) {
      if ((err as { code?: unknown })?.code === "AGENT_SELECTION_REQUIRED") {
        logger.warn?.("consolidation cron job needs agents.defaults.systemAgent.agentId set on a multi-agent host");
        return "owner-required";
      }
      throw err;
    }
    logger.info?.("created managed consolidation cron job");
    return "added";
  }
  for (const job of duplicates) await cron.remove(job.id);

  // An operator-paused job stays paused: `enabled` is never patched.
  const patch: Partial<Omit<CronJobCreate, "declarationKey" | "enabled">> = {};
  if (primary.name !== desired.name) patch.name = desired.name;
  if (primary.description !== desired.description) patch.description = desired.description;
  if (primary.schedule?.kind !== "cron" || primary.schedule.expr !== desired.schedule.expr ||
      primary.schedule.tz !== desired.schedule.tz) patch.schedule = desired.schedule;
  if (primary.sessionTarget !== "isolated") patch.sessionTarget = "isolated";
  if (primary.wakeMode !== "now") patch.wakeMode = "now";
  if (primary.payload?.kind !== "agentTurn" || primary.payload.message !== desired.payload.message ||
      primary.payload.lightContext !== true) patch.payload = desired.payload;
  if (primary.delivery?.mode !== "none") patch.delivery = desired.delivery;
  if (Object.keys(patch).length === 0) return "noop";
  await cron.update(primary.id, patch);
  logger.info?.("updated managed consolidation cron job");
  return "updated";
}

/** True only for the host cron turn carrying the trigger token, never a user message. */
export function isConsolidationTrigger(trigger: unknown, body: unknown): boolean {
  return trigger === "cron" && typeof body === "string" && body.includes(CONSOLIDATION_TRIGGER_TOKEN);
}

/* -------------------------------------------------------------------------- */
/* State store                                                                */
/* -------------------------------------------------------------------------- */

const EMPTY_STATE: ConsolidationState = { version: 1, transcriptCheckpoints: {} };

/**
 * One JSON file per agent under `<stateDir>/memory-qdrant-forge/`. Writes go
 * to a temp file and rename into place so a crash never leaves a torn file.
 * Without a state dir (service not started yet) state lives in memory only.
 */
export function createConsolidationStateStore(getStateDir: () => string | undefined): ConsolidationStateStore {
  const memory = new Map<string, ConsolidationState>();
  const fileFor = (dir: string, agentId: string) =>
    join(dir, "memory-qdrant-forge", `consolidation-${createHash("sha256").update(agentId).digest("hex").slice(0, 16)}.json`);

  return {
    async load(agentId) {
      const dir = getStateDir();
      if (!dir) return structuredClone(memory.get(agentId) ?? EMPTY_STATE);
      let raw: string;
      try {
        raw = await readFile(fileFor(dir, agentId), "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(EMPTY_STATE);
        throw err;
      }
      const parsed = JSON.parse(raw) as Partial<ConsolidationState>;
      if (parsed.version !== 1 || typeof parsed.transcriptCheckpoints !== "object" || !parsed.transcriptCheckpoints) {
        throw new Error("consolidation state file has an unexpected shape");
      }
      return parsed as ConsolidationState;
    },
    async save(agentId, state) {
      const dir = getStateDir();
      if (!dir) {
        memory.set(agentId, structuredClone(state));
        return;
      }
      const path = fileFor(dir, agentId);
      await mkdir(join(dir, "memory-qdrant-forge"), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
      await rename(tmp, path);
    },
  };
}
