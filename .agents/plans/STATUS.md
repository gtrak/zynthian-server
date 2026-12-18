# Plan status tracker

Single authoritative status table for active plans. Landing an issue updates its
row in the same commit with evidence (command, output path, live probe result).

| Plan | Issue | Status | Evidence |
|---|---|---|---|
| 001-push-followups-and-python-fastpath | 01 bridge snapshot cache + transport RPC | open | — |
| 001-push-followups-and-python-fastpath | 02 Python native fast path | open | — |
| 001-push-followups-and-python-fastpath | 03 unified push scheduler + resync/revs | open | — |
| 001-push-followups-and-python-fastpath | 04 push payload and record hygiene | open | — |
| 001-push-followups-and-python-fastpath | 05 watcher and bridge reconnect hardening | open | — |
| 001-push-followups-and-python-fastpath | 06 bridge upgrade automation + Rust push verification | open | — |
| 001-push-followups-and-python-fastpath | 07 SPA push cleanup | open | — |
| 001-push-followups-and-python-fastpath | 08 structural and harness cleanup | open | — |

## Notes

- Plan created from baseline commit `e9f9bd3`; re-derive all counts/metrics before
  relying on them (see PLAN.md Baseline).
- Archive this plan as `.agents/plans/archive/001-push-followups-and-python-fastpath.md`
  with PLAN.md + issue files verbatim when complete.
