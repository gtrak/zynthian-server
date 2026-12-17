// Backup & restore: pure envelope inspection/status helpers, the reducer flow
// (choose file -> inspect -> confirm -> restore -> result/cancel/error) and a
// static scan that the panel exposes the documented element ids.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import type { AppModel } from "../domain/model.js"
import { AppMessage } from "../domain/messages.js"
import type { CoreCmd } from "../domain/commands.js"
import { update } from "../core/update.js"
import {
  BACKUP_FILES,
  BACKUP_FORMAT,
  BACKUP_VERSION,
  backupConfirmText,
  backupStatusText,
  inspectBackup,
  inspectBackupText,
  parseJsonText,
} from "../core/backup.js"
import { baseModel } from "./fixtures.js"

const tags = (cmds: ReadonlyArray<CoreCmd>) => cmds.map((c) => c._tag)
const step = (m: AppModel, msg: AppMessage) => update(m, msg)

const envelope = (files: Record<string, unknown> = { "webui-routes.json": [] }) => ({
  format: BACKUP_FORMAT,
  version: BACKUP_VERSION,
  createdAt: 1700000000,
  files,
})

const summaryOf = (files: Record<string, unknown> = { "webui-routes.json": [] }) => ({
  createdAt: 1700000000,
  files: Object.keys(files).sort(),
})

describe("backup inspection", () => {
  test("a valid envelope summarizes its files", () => {
    const inspected = inspectBackup(
      envelope({
        "webui-setlist.json": { items: [], activeId: null },
        "webui-decks.json": { decks: [] },
      }),
    )
    expect(inspected.error).toBeNull()
    expect(inspected.summary).toEqual({
      createdAt: 1700000000,
      files: ["webui-decks.json", "webui-setlist.json"],
    })
    // Every allowlisted file is accepted.
    const all = Object.fromEntries(BACKUP_FILES.map((name) => [name, {}]))
    expect(inspectBackup(envelope(all)).summary?.files).toEqual([...BACKUP_FILES].sort())
  })

  test("invalid files give a readable error instead of throwing", () => {
    expect(inspectBackupText("not json at all").error).toContain("not valid JSON")
    expect(inspectBackupText("").error).toContain("not valid JSON")
    expect(inspectBackup(null).error).toContain("JSON object")
    expect(inspectBackup([]).error).toContain("JSON object")
    expect(inspectBackup({ format: "other", version: 1, files: {} }).error).toContain("envelope")
    expect(inspectBackup({ format: BACKUP_FORMAT, version: 2, files: {} }).error).toContain("version")
    expect(inspectBackup({ format: BACKUP_FORMAT, version: 1 }).error).toContain("files")
    expect(inspectBackup({ format: BACKUP_FORMAT, version: 1, files: {} }).error).toContain("no files")
    const unknown = inspectBackup(envelope({ "webui-routes.json": [], "../etc/passwd": [] }))
    expect(unknown.summary).toBeNull()
    expect(unknown.error).toContain("unexpected file in backup")
    // A missing createdAt still summarizes (the server re-validates anyway).
    const undated = inspectBackup({ format: BACKUP_FORMAT, version: 1, files: { "webui-seq.json": {} } })
    expect(undated.summary).toEqual({ createdAt: null, files: ["webui-seq.json"] })
  })

  test("JSON parsing distinguishes valid null from a parse failure", () => {
    expect(parseJsonText("null")).toEqual({ ok: true, value: null })
    const bad = parseJsonText("{oops")
    expect(bad.ok).toBe(false)
  })
})

describe("backup status text", () => {
  test("every phase reads clearly", () => {
    const base = baseModel().backup
    expect(backupStatusText(base)).toBe("no backup file chosen")
    expect(backupStatusText({ ...base, fileName: "box.json", fileSize: 2048 })).toBe(
      "chosen: box.json (2.0 KiB)",
    )
    expect(backupStatusText({ ...base, phase: "reading" })).toBe("reading backup…")
    expect(
      backupStatusText({
        ...base,
        phase: "confirming",
        summary: { createdAt: 1700000000, files: ["webui-routes.json", "webui-seq.json"] },
      }),
    ).toBe("backup ready: 2 file(s)")
    expect(backupStatusText({ ...base, phase: "restoring" })).toBe("restoring…")
    expect(
      backupStatusText({
        ...base,
        phase: "done",
        restored: ["webui-routes.json"],
        restartRequired: [],
      }),
    ).toBe("restored webui-routes.json")
    expect(
      backupStatusText({
        ...base,
        phase: "done",
        restored: ["webui-decks.json"],
        restartRequired: ["webui-decks.json"],
      }),
    ).toContain("restart required for webui-decks.json")
    expect(backupStatusText({ ...base, phase: "error", message: "boom" })).toBe("boom")
    expect(backupStatusText({ ...base, phase: "error" })).toBe("restore failed")
  })

  test("confirm prompt names the files that will be replaced", () => {
    const text = backupConfirmText({ createdAt: 1700000000, files: ["webui-routes.json"] })
    expect(text).toContain("Replace config files on the box?")
    expect(text).toContain("webui-routes.json")
    expect(text).toContain("1 file(s)")
    const undated = backupConfirmText({ createdAt: null, files: ["webui-seq.json"] })
    expect(undated.startsWith("Replace config files on the box? ")).toBe(true)
  })
})

describe("backup reducer flow", () => {
  test("choose file -> inspect -> confirm -> restore -> done", () => {
    const start = baseModel()
    const [chosen] = step(start, AppMessage.SelectedBackupFile({ name: "box.json", size: 512 }))
    expect(chosen.backup.fileName).toBe("box.json")
    expect(chosen.backup.fileSize).toBe(512)
    expect(chosen.backup.phase).toBe("idle")

    const [reading, inspectCmds] = step(chosen, AppMessage.ClickedBackupRestore())
    expect(reading.backup.phase).toBe("reading")
    expect(tags(inspectCmds)).toEqual(["InspectBackupFile"])

    const [confirming, confirmCmds] = step(
      reading,
      AppMessage.BackupFileInspected({ summary: summaryOf({ "webui-decks.json": { decks: [] } }) }),
    )
    expect(confirming.backup.phase).toBe("confirming")
    expect(confirming.backup.summary?.files).toEqual(["webui-decks.json"])
    expect(tags(confirmCmds)).toEqual([])

    const [restoring, restoreCmds] = step(confirming, AppMessage.ClickedBackupConfirm())
    expect(restoring.backup.phase).toBe("restoring")
    expect(tags(restoreCmds)).toEqual(["RestoreBackup"])

    const [done, doneCmds] = step(
      restoring,
      AppMessage.BackupRestored({
        restored: ["webui-decks.json", "webui-routes.json"],
        restartRequired: ["webui-decks.json"],
      }),
    )
    expect(done.backup.phase).toBe("done")
    expect(done.backup.summary).toBeNull()
    expect(done.backup.restored).toEqual(["webui-decks.json", "webui-routes.json"])
    expect(done.backup.restartRequired).toEqual(["webui-decks.json"])
    // Restored config refreshes routes and live box state.
    expect(tags(doneCmds)).toEqual(["RefreshAll", "FetchRoutes"])
  })

  test("restore without a chosen file reports a readable error and sends nothing", () => {
    const [errored, cmds] = step(baseModel(), AppMessage.ClickedBackupRestore())
    expect(errored.backup.phase).toBe("error")
    expect(errored.backup.message).toBe("choose a backup file first")
    expect(cmds).toEqual([])
  })

  test("an invalid file is rejected without touching the chosen file", () => {
    const [chosen] = step(baseModel(), AppMessage.SelectedBackupFile({ name: "bad.json", size: 3 }))
    const [reading] = step(chosen, AppMessage.ClickedBackupRestore())
    const bad = inspectBackupText("{oops")
    const [rejected] = step(reading, AppMessage.BackupFileRejected({ message: bad.error ?? "" }))
    expect(rejected.backup.phase).toBe("error")
    expect(rejected.backup.fileName).toBe("bad.json")
    expect(rejected.backup.summary).toBeNull()
    // Confirming cannot fire from an error state.
    expect(step(rejected, AppMessage.ClickedBackupConfirm())).toEqual([rejected, []])
    // Picking another file resets the status.
    const [next] = step(rejected, AppMessage.SelectedBackupFile({ name: "good.json", size: 900 }))
    expect(next.backup.phase).toBe("idle")
    expect(next.backup.message).toBeNull()
    expect(next.backup.fileName).toBe("good.json")
  })

  test("cancel leaves the confirm step; a failed restore is readable", () => {
    const [chosen] = step(baseModel(), AppMessage.SelectedBackupFile({ name: "box.json", size: 10 }))
    const [reading] = step(chosen, AppMessage.ClickedBackupRestore())
    const [confirming] = step(reading, AppMessage.BackupFileInspected({ summary: summaryOf() }))
    const [idle, cancelCmds] = step(confirming, AppMessage.ClickedBackupCancel())
    expect(idle.backup.phase).toBe("idle")
    expect(idle.backup.summary).toBeNull()
    expect(cancelCmds).toEqual([])
    // Cancelling while idle is a no-op.
    expect(step(idle, AppMessage.ClickedBackupCancel())).toEqual([idle, []])

    const [restoring] = step(confirming, AppMessage.ClickedBackupConfirm())
    const [failed] = step(restoring, AppMessage.BackupRestoreFailed({ message: "unexpected file in backup: x" }))
    expect(failed.backup.phase).toBe("error")
    expect(failed.backup.message).toBe("unexpected file in backup: x")
    // A late inspected/rejected result never overrides a terminal phase.
    expect(step(failed, AppMessage.BackupFileInspected({ summary: summaryOf() }))).toEqual([failed, []])
  })

  test("busy phases ignore repeated restore clicks; results outside reading are ignored", () => {
    const [chosen] = step(baseModel(), AppMessage.SelectedBackupFile({ name: "box.json", size: 10 }))
    const [reading] = step(chosen, AppMessage.ClickedBackupRestore())
    expect(step(reading, AppMessage.ClickedBackupRestore())).toEqual([reading, []])
    const idle = baseModel()
    expect(step(idle, AppMessage.BackupFileInspected({ summary: summaryOf() }))).toEqual([idle, []])
    // A cleared file selection is ignored rather than blanking the status.
    expect(step(chosen, AppMessage.SelectedBackupFile({ name: null, size: null }))).toEqual([chosen, []])
  })
})

describe("backup panel markup", () => {
  test("the shared health panel exposes the documented element ids", () => {
    const source = readFileSync(new URL("../view/overlays.ts", import.meta.url), "utf8")
    for (const id of [
      "backup-download",
      "backup-file",
      "backup-restore",
      "backup-confirm",
      "backup-status",
    ]) {
      expect(source).toContain(`.id("${id}")`)
    }
    expect(source).toContain("Backup & restore")
    expect(source).toContain("decks + recovery snapshot")
    expect(source).toContain("healthPanelBody")
    expect(source).toContain("backupPanelBody")
  })
})
