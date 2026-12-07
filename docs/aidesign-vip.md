# Design 2D VIP migration · v0.11.35 · 2026-11-27

Observed on the user's authenticated Chrome profile at
https://aidesignmmo.com/design-2d-vip, public bundle `index-C397M5XR.js`.
The verified existing modes/create/poll function hashes are still present.
Read-only mode discovery reports these allowed modes at one credit/image:

| Idea Radar logical mode | Preferred VIP API mode | Standard fallback |
| --- | --- | --- |
| Cloner | `design_2d_vip_clone_ultra` | `clone_design` |
| Redesign / Template Series | `design_2d_vip_redesign_ultra` | `redesign` |
| Redesign Auto | `design_2d_vip_redesign_auto_ultra` | `redesign_auto` |
| Redesign Style | `design_2d_vip_redesign_style` | None; never change style/mode |

New workers open `/design-2d-vip`. Before a fresh submission, use the VIP
catalog first. A definitively missing or disallowed VIP mode permits reading
the standard catalog and selecting only the corresponding logical mode.
A network/read/authentication error, incompatible schema, or a price other
than one does not authorize fallback or a new charged submission.

Job ID/receipt recovery and polling precede mode discovery. Existing standard
jobs remain attached to their exact IDs, even if VIP is unavailable. Once a
submission is in flight or its outcome is ambiguous, only recover/poll it;
never switch route and create another image. Receipts and remote checkpoints
record route/mode. Ordinary poll updates preserve those fields.

Both routes keep per-row prompts, image URL, 4500×5400 output, top alignment,
and explicitly requested Analytics. No paid mockup option is enabled. Style
uses the verified VIP style IDs, with explicit mappings for existing UI labels;
unknown styles fail rather than being substituted. The VIP custom listbox is
supported for manual/form-only preview; automatic work does not wait for it.

Five-worker orchestration and exact output/asset-ID matching are unchanged.
No existing sessions, queues, outputs or Etsy library data are rewritten.

At preparation time, isolated regression coverage verifies VIP preference,
equivalent standard fallback before create, price/network safety, Template
Series instruction and style payloads, legacy tracking, ambiguous receipts,
and route persistence across backend restart. Full regression: 335 JavaScript
tests and 46 collector tests passed. Installed live generation is
pending Companion Reload and a separately authorized probe (limit 20 credits).

## Installed live verification passed · 2026-11-27

The user reloaded Companion v0.11.35 and authorized up to 20 credits. The
installed owned worker opened `/design-2d-vip` and reported v0.11.35 IDLE.

- One Auto Ultra job completed with an exact remote ID, valid 4500×5400 PNG,
  exact asset ID and Amazon Analytics READY. Reloading its worker while running
  retained the same remote ID and exactly one submission.
- Batch `06d71e30-4e3b-4ff4-9a68-83066d6ae93a` completed 6/6 Auto Ultra jobs.
  Five distinct worker tabs reached REMOTE_RUNNING with five distinct remote
  IDs without activating the background tabs. Row 6 was submitted while
  original rows were still running, confirming automatic slot refill.
- One Clone Ultra, one prompt-bearing Redesign Ultra and one Style Cartoon
  also completed with PNG and Analytics READY, using the exact VIP mode IDs.
- Final: 10 jobs, 10 unique remote IDs, 10 unique PNG URLs, 10 exact asset IDs,
  10 Analytics READY, no failures, and exactly one submission per job. All ten
  downloaded byte streams were valid 4500×5400 PNGs.
- The visible account balance changed from 16,374 to 16,364: **10 credits**,
  within the authorized 20. No additional mockup service was enabled.
- The original 29-row user queue remained byte-for-byte equal to its backup;
  the Etsy library file's SHA-256 remained unchanged. Only clearly named probe
  sessions and jobs were added; no user batch was replayed.

Read-only evidence and anti-replay ledger:
`.runtime/vip-live-probe-20261127.json`. Original run backup:
`%LOCALAPPDATA%/IdeaRadar/backups/vip-probe-20261127`.

UI verification confirmed all six batch cards, loaded 400px thumbnails,
VIP labels and metadata links, plus individual Clone/Redesign/Style results.
It also exposed misleading candidate-wide legacy attempt numbering on fresh
Clone/Redesign jobs. Output Review now uses per-job retry hints/recovery counts
for aidesign jobs, preserving historical QA numbering on legacy jobs. Batch
snapshots include the platform marker. This display-only fix needs no new
extension version and creates no additional image jobs.

Post-fix regressions: 336 JavaScript tests and 46 collector tests passed.
Live standard fallback was not forced by changing account permissions or
triggering maintenance. Its safe pre-submission-only behavior was verified
with isolated contract/worker tests; ambiguous submissions never fall back.
