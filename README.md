# Steward

Steward updates your self-hosted apps and undoes any update that breaks one.

It lives on a [Sprite](https://sprites.dev), next to the app it looks after. Today that app is [Memos](https://github.com/usememos/memos), a notes app many people moved to after leaving Google Keep and Pocket.

Live: [the notes](https://steward-b6vmx.sprites.app) and [Steward's page](https://steward-b6vmx.sprites.app/steward), read-only without the owner key.

## Why it needs a whole-machine checkpoint

Once Memos migrates its database, the old version refuses to start on it ("cannot downgrade schema version"). Putting the old binary back does nothing. The only way back is the machine as it was before the update.

Steward takes a Sprite checkpoint before every step, so an update that breaks something is undone in about 3 seconds, migration and all.

## What a run does

1. Finds the newest Memos release on GitHub.
2. Works out the path. Each new build is started on a copy of the data first, and Memos says itself when it needs an earlier step ("First upgrade to v0.31.0").
3. Asks **Jev** (TypeSafe AI, through the Sprites connector) to read the notes of every release on the path and say which of your saved requests each one breaks. The saved request here is saving a memo through `/api/v1/memos`, the old API every Memos client used before 26.10. No real share page or shortcut ships with this repo; Steward checks the request such a tool makes. Jev's answer names the culprit release in the report. It doesn't decide whether Steward tries an update, since every step runs under a checkpoint anyway.
4. For each step: holds visitors on a "back in a minute" page, takes a checkpoint, installs the build and runs the checks:
   - Memos answers.
   - It runs the new version.
   - Every note is still there.
   - Your saved requests still work. These are replayed read-only.
5. Keeps the step if every check passes. If one fails, it restores the checkpoint.
6. Writes a plain report and copies it, with a snapshot of your notes, to **Box**. Checkpoints disappear with the Sprite; the Box copy doesn't.

The restore restarts the machine and kills the process that asked for it. Steward's journal lives in `/tmp`, which checkpoints don't cover. So the restarted front reads the journal and finishes the report. While a run works, Steward holds the Sprite awake through the Tasks API, and releases it when the run ends.

## The demo run

Memos 0.30.0 with 12 notes. Press **Update Memos**. The newest release on 29 Nov 2026 is 26.11.3:

- Memos 26.11.3 says it needs 0.31.0 first, so the path is 0.30.0 → 0.31.0 → 26.11.3.
- Jev flags the 26.10.0 notes: they remove the old API.
- 0.31.0 passes every check and is kept.
- 26.11.3 starts and looks healthy, with 12 of 12 notes. But saving through `/api/v1` now gets `410 Gone`.
- Steward restores the checkpoint. Memos is back on 0.31.0 with all 12 notes, and the report and a snapshot go to Box.

The whole run takes about 22 seconds, from the button to the Box copy. This is a real breaking change in a real release, not an injected error. A health check alone stays green through it.

## Jev's job, checked

Steward asked Jev whether five real Memos releases break `POST /api/v1/memos`. It said yes only for 26.10.0 (0.95), which is right for all five. Plain keyword checks fail here:
- "removed" appears in four of the five release notes;
- "/api/v1" appears in 0.31.0, which doesn't break it.

## Run it

1. Create a Sprite with a label: `sprite create --label steward steward`.
2. In the Fly dashboard, add the **Box** and **TypeSafe AI** connectors. Under each one's access settings, give it to Sprites with the label `steward`.
3. Run `./deploy.sh steward`. It installs Memos 0.30.0, an owner account with sign-up closed, sample notes and Steward's front on the web port.
4. Open `https://<sprite-url>/steward?key=<owner-key>` once. The key is in `/home/sprite/steward/owner-key` on the Sprite. Steward swaps it for a cookie, so the address shows only `/steward`. Without the key the page is read-only.

## Files

- `run.js`: a run. It finds the path, asks Jev, then for each step takes a checkpoint, installs, checks, and keeps or restores. Then it reports and copies to Box.
- `server.js`: the front. It serves `/steward`, forwards everything else to Memos, holds visitors during an update and resumes a run after a restore.
- `setup.js`: the first install on a fresh Sprite.
- `deploy.sh`: copies the files to a Sprite and runs the setup.

## Limits

- One app (Memos) and one saved request.
- One owner, one key. The key lives in a cookie after the first visit.
- "Undo last update" restores the checkpoint taken before the last kept update, so notes written since then are lost. Memos itself says your backup is the way back.
- A restore brings back the whole machine, Steward's own code included, as it was at that checkpoint.
- There's no scheduled run yet. Any outside cron that presses Update would do.
