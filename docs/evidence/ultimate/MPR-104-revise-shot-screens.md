# A story's shots as cards, and revising a shot (MPR-104)

**Part a** (pull request 315): the cards, the take stack, how a take was made, what was tried, and the way to the take review. **Part b** (pull request 318): revising a shot from its card or from a made video, in Create, with the run's video added to the same shot.

## What was found (step 0)

At `e2ffb4a`, by reading:

- No `ShotCards`, no `shot-revise` or `create-revise` test id, and `GeneratePanel` has no `target`. `src/story` exists since MPR-106 and is already in the `lint` script.
- MPR-102, MPR-103 and SS-006 are verified.
- **FD-11** is undecided. Its condition is that the Blender pull requests in flight that touch `src/create` and `src/main.tsx` merge first. One is open, pull request 279; of the files here it touches `src/i18n.ts` only, as added lines.
- `TakeReview` shows every story of the project and a row for each take, so `focusShot` needs no change of what it shows: the shot's rows are found by document and shot, and the first with a button gives it the focus.

## How it was read where the card leaves room

- **`shot-review`** opens the Director's section and moves the focus to the first `take-review-open` of the shot; the person opens it. Nothing is proposed or applied on the way. When no take of the shot can be reviewed, its first row takes the focus instead, and else the review itself.
- **A shot with no take** shows that it has none, its review button and what was tried. `shot-revise` is part b's.
- **"not known"** is said for anything the service did not give or that is not well formed, and never as zero: a time, the allowance used (which no route reports today), a take's record, or the whole list. An answer that is not well formed shows no card from it.
- **The level** is the record's origin: L1 for a generation, L3 for a render, L0 otherwise and for an origin the page does not know.
- **The prompt** is on no card.
- **The take an attempt made** is named when the card has it; "not here any more", "not on this card yet" (the history is read after the card), "none" when nothing it made came in, and otherwise not known: what came in may have been a take that was taken out since.
- **What could not be read** keeps what was read before, says so, and has "Try again".
- **The attempts** are the history as it was when it was opened; a project that moved on reads it again from the first page.
- **The details of the Director's section** are now held by the page (`open` with `onToggle`), so that a card can open it. A person's own click works as before.
- **Part b. Which take a revision begins from:** the card's focused take, or none for a shot without a take ("Make a take for this shot", offered only when a model is). A made video in Create revises the shot that holds it, the take whose making was kept first.
- **Part b. What begins it:** the prompt, the seed and the model of the draft; the direction is cleared, since the words that were sent hold it. Typed words are replaced only after the person chooses. The picture a draft began from is chosen again when Create can start from it; when it cannot, the start waits and says so.
- **Part b. When a start waits:** while the draft is read, could not be read, gives nothing to begin from, waits for the person's choice, or has a check that stops it. Every check is listed with its state in words, those that stop it first.
- **Part b. After the run:** with the take added, Create says so, offers "Back to the shot" and goes back to making a new shot; when the take is not added, the service's reason is shown, the video stays in the project, and bringing it in again tries again. A run already made for a shot is never made a new shot when the page opens again.
- **Part b. A note why a take was revised** (OA-5's first half, an input of the start command) has no field on the page: the card names none. Reported, not built.

## What to know when reading it

- `yamakan.take.list` is asked for once per story and revision by the cards, and once more by the take review beside them, as before.
- The Arabic words are unreviewed.
- SS-011 is to reuse the intent setter, `startRevise` in `src/main.tsx`; nothing is added under `src/editor`.
- **Since Wan was withdrawn (2026-11-29)** a revision runs CogVideoX-2b, and no picture is offered to start from; a take of Wan is begun from as one whose model is no longer offered, and is stopped by that check.

## Evidence

- **Tests:** `tests/shot-cards.test.ts`, over what the commands answer; for part b, `tests/create-model.test.ts` (the draft, the choice, the order of the checks, the shot that holds a video); and `tests/i18n.test.ts`.
- **In real Edge on the founder host (Windows), against the real service:** `npm run qualify:revise-shot-screens`. Its receipt, `MPR-104-revise-shot-screens-receipt.json` (at `f6c1795`, clean checkout), says part a PASS and part b BLOCKED where a video is brought in, after its first two steps in each language. Once in English and once in Arabic, by the keyboard alone from the tab to the review: the cards and the take the cut shows; arrows, Home and End; a take's record read only when it is opened; Escape; what was tried, with one that failed and one refused before it was sent and dismissed, the gaps, and the use that is not known; 375 pixels with no sideways scroll; the review, where a take is applied, shown on its card, and undone; and another project opened with the Director's section still open, whose review must not take the focus that was asked for in the first (it did, when the check for it was taken out by hand), and shows 200 cards of 8 takes with no request of their own. The undo is the command, not a button, and brings the earlier take back. No engine, no model, no network and no spend.
- **Screenshots,** named in the receipt, in `MPR-104-revise-shot-screens/`, from the founder host: the cards in English and Arabic, at 375 pixels too, the applied notice, and the revise banner with its checks. Those of part b's later steps stayed on GitHub's machine.
- **What must still pass:** `qualify:take-review` (SS-006), with the other real checks, on GitHub's Linux machine: passed at `b52434f` (run 45341554314), and again for the head that is merged (see the pull request). `npm run test:e2e` runs in the pull request's own CI. `qualify:create` is **BLOCKED** on the founder host: its receipt and draft steps passed, and it stopped where a video is brought in, which no media check can do there today. `qualify:create-durable`, one of the real checks that passed, brings one in through Create.
- **Part b, on GitHub's Linux machine:** the same check (`real-checks.yml`), with a stand-in for the Kaggle CLI and a test pattern as its video: **PASS at `9736d06`** (run 46257293473), parts a and b, 32 steps, clean checkout. Its receipt is `MPR-104-revise-shot-screens-linux-receipt.json`. In English and in Arabic, by the keyboard: Revise this shot opens Create on the take, says the shot, fills the prompt, seed and model, and asks before typed words go; the start carries the shot and the take it revises; brought in, the video is a take of the same shot and no "Made in Create" shot is made; back at the shot the new take has the focus and names its base and the seed that changed; the take review places it and one undo returns the earlier take; a take of Wan names the check that stops it; a take without a record says why; what was agreed for another shot does not count; the banner fits 375 pixels; Create goes back to making a new shot; and, in a workspace of its own, a run whose shot is taken out while it runs comes in as a video that is no take, with the reason shown, the video kept and no shot made. A full shot cannot come to that: the service refuses a run for it before it starts. Its screenshots stayed on that machine. On the founder host part b is **BLOCKED** where the video is brought in.
- **The stand-ins:** the workspace's videos are rows and ten bytes that no decoder is asked about, and its runs are rows of the job table written by the real ledger. So part a says nothing of a run or of a video; part b's runs go to the stand-in, and no model was run.

Three runs failed before that while the founder's computer was busy: once its opening was aborted, twice there was no session inside Playwright's 30 seconds. Why is not known for certain; the same steps passed once the check waited for up to 120 seconds and the computer was less busy.

## Not covered

- A real Kaggle run of a revision (FD-3 and the quota).
- That the still-consent box is never filled from a draft: no model that starts from a picture is offered since Wan was withdrawn, so there is no box to fill. The rule holds by reading: the box is ticked only by the person, and a tick counts only for the shot and the asking it was given for.
- The screenshots of part b's steps after the start, which stayed on GitHub's machine.
- On the Arabic page the service's check sentences are in English.
- A render (Blender) take on a card is in the unit tests only.
- A history of more than one page is in the unit tests only.
- That typing in Create does not draw the Story page again is by reading (the cards are memoized), not measured.
- No screen reader was used.
