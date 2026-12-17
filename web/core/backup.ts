// Pure helpers for the backup & restore panel: JSON parsing, envelope
// inspection and operator-facing status text. The server re-validates every
// restore, so this only gives a readable confirm summary before anything is
// posted and turns a bad file into a readable error instead of a crash.

import type { BackupState, BackupSummary } from "../domain/model.js"

export const BACKUP_FORMAT = "zynthian-webui-backup"
export const BACKUP_VERSION = 1

/** Files a backup may contain (mirrors the server allowlist, in order). */
export const BACKUP_FILES: ReadonlyArray<string> = [
  "webui-decks.json",
  "webui-deck-recovery.zss",
  "webui-routes.json",
  "webui-seq.json",
  "webui-setlist.json",
  "webui-launchpad.json",
  "webui-favorites.json",
  "webui-mpk.json",
]

export type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string }

export const parseJsonText = (text: string): JsonParseResult => {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "invalid JSON" }
  }
}

export interface BackupInspection {
  readonly summary: BackupSummary | null
  readonly error: string | null
}

/** Validates a parsed backup envelope and summarizes the files it carries. */
export const inspectBackup = (value: unknown): BackupInspection => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { summary: null, error: "backup file must hold a JSON object" }
  }
  const envelope = value as Record<string, unknown>
  if (envelope.format !== BACKUP_FORMAT) {
    return { summary: null, error: `not a ${BACKUP_FORMAT} envelope` }
  }
  if (envelope.version !== BACKUP_VERSION) {
    return { summary: null, error: `unsupported backup version (expected ${BACKUP_VERSION})` }
  }
  const files = envelope.files
  if (files === null || typeof files !== "object" || Array.isArray(files)) {
    return { summary: null, error: "backup envelope has no files object" }
  }
  const names = Object.keys(files as Record<string, unknown>)
  if (names.length === 0) return { summary: null, error: "backup contains no files" }
  const unknown = names.filter((name) => !BACKUP_FILES.includes(name))
  if (unknown.length > 0) {
    return { summary: null, error: `unexpected file in backup: ${unknown.join(", ")}` }
  }
  const createdRaw = envelope.createdAt
  const createdAt =
    typeof createdRaw === "number" && Number.isInteger(createdRaw) ? createdRaw : null
  return { summary: { createdAt, files: [...names].sort() }, error: null }
}

/** Parses and inspects the raw text of a chosen backup file. */
export const inspectBackupText = (text: string): BackupInspection => {
  const parsed = parseJsonText(text)
  if (!parsed.ok) return { summary: null, error: `backup file is not valid JSON: ${parsed.message}` }
  return inspectBackup(parsed.value)
}

/** One-line status under the backup controls. */
export const backupStatusText = (backup: BackupState): string => {
  switch (backup.phase) {
    case "idle":
      return backup.fileName === null
        ? "no backup file chosen"
        : `chosen: ${backup.fileName} (${formatBytes(backup.fileSize)})`
    case "reading":
      return "reading backup…"
    case "confirming":
      return backup.summary === null
        ? "backup ready to restore"
        : `backup ready: ${backup.summary.files.length} file(s)`
    case "restoring":
      return "restoring…"
    case "done": {
      const names = backup.restored.join(", ")
      if (backup.restartRequired.length > 0) {
        return `restored ${names} — restart required for ${backup.restartRequired.join(", ")}`
      }
      return `restored ${names === "" ? "backup" : names}`
    }
    case "error":
      return backup.message ?? "restore failed"
  }
}

/** Confirmation prompt shown before the restore request is sent. */
export const backupConfirmText = (summary: BackupSummary): string => {
  const when = summary.createdAt === null ? "" : ` (created ${new Date(summary.createdAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC)`
  return `Replace config files on the box?${when} ${summary.files.length} file(s): ${summary.files.join(", ")}`
}

const formatBytes = (size: number | null): string => {
  if (size === null || !Number.isFinite(size)) return "unknown size"
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`
}
