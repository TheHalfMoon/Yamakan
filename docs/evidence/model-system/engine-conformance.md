# MPR-206: the engine operations, and the conformance kit

The five operations written down, the kit, and the intake checklist (part a), and every adapter registered with the kit: the in-process fake, ComfyUI's and Kaggle's, each passing every check with no scenario unavailable. The version-1 bridge, the fourth when this card was written, failed two checks (below) and was retired by the founder's decision of 2026-11-30 (pull request 334); nothing runs it.

## What was found (step 0)

At `6e0b5b6`, by reading: `Operation` has five names; neither document, kit nor checklist existed; `createFakeEngineV2` was used by `tests/engines.test.ts`, `tests/capability-report.test.ts` and `scripts/qualify-revisable-shot.mjs` (the card says the first only); the four files are the only ones under `core/engines` that make an `EngineAdapterV2`, and `reconcile` is `status` in each; `docs/MODEL_CAPABILITIES.md` names thirteen operations, two of them the contract's. MPR-201 and MPR-207 are merged, so `ended-failure-has-class` is here.

## What a check is

Each is in `tests/fixtures/engine-conformance.ts` beside the sentence of the contract or the service that it holds an adapter to. A stand-in is put in a state, a run is submitted, and the adapter is asked only through the contract; how often anything was really sent is counted by the harness. One that a stand-in cannot arrange is not asked, is shown as UNAVAILABLE with its reason, and is not a pass. A state with no reason, or with both, is refused before anything is asked.

| Check | What fails it |
|---|---|
| `refusal-sends-nothing` | a request that must be refused is accepted, refused with another reason, or something is sent |
| `unlisted-role-refused` | an input role its capabilities do not list is accepted, one it must have included, or something is sent |
| `limits-held` | a prompt, seed, deadline, size, length or listed frame rate refused at its bound, or one past it accepted; a control that is not listed or is past the contract's range, sound it does not make, or a capability whose hash is not its own |
| `status-parses` | an answer that is not of the contract's form, or is about another run |
| `states-told-as-they-are` | a run told as something it is not in the state it was put in, before a restart or after it |
| `ended-failure-has-class` | a failed or stopped run that names no kind of end, or another answer that names one |
| `ref-usable-at-once` | a run's name that cannot be asked about before anything else |
| `same-attempt-never-sent-twice` | one attempt and generation sent other than once: one after the other, both at once, while its run goes on, after an uncertain answer, a failure or a stop |
| `uncertain-sends-nothing-more` | an uncertain send that is not said, is sent again, is lost when it landed, or is called finished when it did not |
| `restart-reconciles-without-sending` | a new adapter that sends, however often it is asked and in whatever state the run is |
| `unknown-ref-answered-honestly` | a run never issued, or lost, that is called finished or stopped |
| `cancel-never-overclaims` | a stop that claims what did not happen there: that it ended what goes on or was never there, that it was refunded, or anything of a remote where there is none |
| `artifact-verified` | a finished run whose files do not read as declared |
| `corrupt-artifact-rejected` | files that are not the declared ones, taken |
| `diagnostic-bounded` | a message that is too long or holds a path |
| `location-declared` | an adapter that sends elsewhere and does not say where, or the other way round |
| `row-before-send` | a send before the run's row |
| `ref-before-poll` | a question before the row has the run's name |
| `uncertain-row-not-resent` | an uncertain run sent again by a new service over the same rows |
| `continuing-stop-blocks-import` | a stopped run brought in, one that finished there all the same included |
| `corrupt-result-not-imported` | a file that is not the declared one brought in |

**In every one of them nothing is sent after the run was:** the count is compared at the end of each state, whatever was asked in it. What a stand-in cannot arrange is told after the rest of the check was asked: a failure of the rest is a failure.

The tests of the kit hold it to this: adapters wrong in one way each, made from the fake, and services wrong in one way each over an adapter that is not, fail the check for that way; a stand-in that is not in the state it says fails; and an adapter made as a class, one whose control takes a narrow range, and one that refuses by an error of a command's kind pass.

## Where this differs from the card

- **Four checks more than its list of ids:** `unlisted-role-refused` and `limits-held`, which its acceptance asks for without an id; `ended-failure-has-class`, which it asks for when MPR-207 is merged; and `states-told-as-they-are`, without which an adapter that calls a running run finished passed, and a stand-in that is not in the state it says.
- **Two states more,** `running` and `failed`: a stop of a run that has ended, and a kind of end that no run has, would prove nothing.
- **`reset()` on the harness,** so that each check starts with nothing sent; `request` and `imports` beside the service's store and ledger, and `make` for the kit's own tests of a wrong service; and `unavailable` in a result.
- **A stop** must also not be followed by a status that says otherwise, and not claim a run that never landed, was lost, had ended or was never issued; on this computer it must not say its process ended while the run goes on, nor that anything was stopped elsewhere; and nothing that goes on or was not there is refunded. The card names only the answer and fewer cases; its objective is that a stop never claims more than happened. That a stop was taken is not that it ended anything: only `unstoppable`, or a run that was not there, may not say so.
- **Of a control only the contract's range is asked,** past it: which values of its own it takes is the engine's, so "accepted at its bound" is not asked of it, nor of how small a size goes or how short a deadline. The other numeric limits are asked at the bound and past it.
- **A request past a limit may be refused by an error of a command's kind,** with nothing sent, as the service takes it. A role, a control, a media type or an output that cannot be honoured must be answered with its reason.
- **A size's bound plus one is plus two,** since a size is even.
- **`ADAPTER_SUITES` and `PENDING` are in `tests/fixtures/engine-suites.ts`,** which the kit's test, the intake's test and the check script read; a test file that imports another runs it. Each names what makes the adapter, its test files and the names it is called by, since an adapter may have its two layers in two files. Every file under `core/engines` that names the contract is in one of its three lists, with a reason if it makes no adapter: a text search cannot tell an adapter in every form, and a file that takes one from a file of another folder is not seen.
- **The fake's "Unknown engine execution." is a `NOT_FOUND` now,** which `unknown-ref-answered-honestly` asks for. Its words are the same.
- **The lost run of the fake** is `failed` with `lostJob`.
- **The contract gained one optional member** (pull request 333), against the card's "not changed": `recipeConstraints?(recipeId)` on `EngineAdapterV2`, what one recipe makes where an engine's recipes of one operation make different things. The contract's id is the same, no adapter has to have it, and the service asks it before an operation's capability.

## What part b found

**ComfyUI's adapter** failed two checks, and is changed:

- **A lost answer was not said** (`uncertain-sends-nothing-more`, `uncertain-row-not-resent`). A prompt whose answer did not come back was followed, and not sent again, but the service was told it had arrived: its row said `sent`. It is `uncertain` now, so the row stays `sending` until the run is seen to have succeeded, as Kaggle's does. Two tests that held it to the older answer are changed with it. The Create page's words for such a run name Kaggle (`create.runUncertain`); no ComfyUI recipe is pinned, so no one can see them today, and the card that enables one changes them.
- **The files of a run it does not know** were an error of no kind (`unknown-ref-answered-honestly`). It is a `NOT_FOUND` now, with the same words.

Its stand-in is the server its own tests have, on loopback, put in each state by what becomes of a prompt; a file that is not the declared one is another each time it is read, and a lost run is one that is in neither its queue nor its history. Only its text to video is asked: that a recipe has one place for a role is held by its own tests. A ComfyUI that is really running was not asked. `adapter()` of a harness may be a promise now, since ComfyUI is asked what it has before it can run anything.

**Kaggle's adapter** (pull request 333) failed the kit, and is changed:

- **It claimed no capabilities,** so nothing could be asked of it. It declares, per operation, what its offered recipes make: one size, one frame rate, one length, no sound, no controls, a first frame only for a model that starts from one. When two recipes of one operation are offered, that is their outer bound, and the new `recipeConstraints` says what each truly makes.
- **It did not hold a request to the contract** (`limits-held`, `refusal-sends-nothing`). It parses every request against `EngineRequestV2Schema` and refuses, before anything is written or sent, what a recipe does not make.
- **It could push the same attempt again** (`same-attempt-never-sent-twice`). A run it holds, or one its record says was sent or answered, answers with its own reference; the same attempt asking another thing is `ATTEMPT_CONFLICT`, an older generation `STALE_ATTEMPT`.
- **The service** asks a run of a recipe for that recipe's own rate and length when the length asked is within a project frame of it, so a CogVideoX run from Create is asked at 8 fps for 6.125 s.

Its stand-in is a Kaggle that outlives an adapter, with the run's record kept as the service keeps it, so a new adapter over it is a restart; a clock moves on with each look. Kaggle offers no way to stop a run, and the adapter says so (`remote: "unstoppable"`). Tests that asked a recipe for a length it does not make, or sent a request the contract does not allow, now ask for what it makes; the first head of that pull request claimed tests passed that had been run before its fence was added, and CI failed them.

**The bridge** (retired on 2026-11-30, by the founder's decision; pull request 334) was never registered. What the kit found of it, before it was retired:

- **Changed:** an engine that throws as it takes a job may have started it. The bridge let that through as a refusal, so the service would have taken it for one, and the same attempt was sent again. It is `uncertain` now and is never sent again. An engine that throws because it refuses a job cannot be told from that, so such a refusal is `uncertain` for good too, which is the safe side. And a job the engine no longer knows was the engine's own error; it is `unknown` now, and has no files.
- **Failing when it was retired:** `states-told-as-they-are` and `uncertain-sends-nothing-more`, for a run that landed though its answer was lost. A version 1 engine named a job only in that answer, so nothing over it could follow the run to its end. The version 1 contract would have had to take a name, as version 2 engines here do, or the bridge be retired: nothing but tests used `bridgeV1` (the command registry read `SERVER_RECIPES` and `recipeHash` from the same file). The founder decided on 2026-11-30 that it is retired, and pull request 334 removed it, with the tests that held it to every other check and to failing these two.

## What to know when reading it

- **The kit proves an adapter over its stand-in,** not over the real engine: whether a real Kaggle or ComfyUI behaves as the stand-in does is another question. The optional note on a real run is BLOCKED (FD-3, quota).
- **The fake's three runs** are of one adapter with a stop that has no remote, one that ends the run and one that does not.
- **`corrupt-artifact-rejected` is also passed by an adapter that names no file or refuses to,** which is as safe.
- **`limits-held` does not ask** about a count of controls or how long an attempt's key may be.
- **`sends()` is what the stand-in counts:** one that does not count a send which never landed cannot show such a send made again.
- **Not asked:** whether a failed run leaves files (the contract does not say), and what a run stopped elsewhere cost.
- **An uncertain answer's own words are not measured** (the card lists diagnostics and notices).
- **The written answers below are checked only to be there.**

## Intake

### kaggle

- `egress`: a run's prompt, seed, run name and script, and for a run from a still a picture made anew from it, go to the person's own private notebook at kaggle.com, by their own Kaggle CLI. The notebook has internet there, and by itself fetches the model's files from huggingface.co and the packages its script asks for.
- `spend`: no money. GPU time of the person's weekly Kaggle quota: about 20 minutes a run was seen, at most an hour by the run's own limit.
- `download`: no model file. The finished video, its receipt and the run's log come back, at most 512 MiB for the video (the runs seen left a few megabytes), and the notebook's script and metadata, to see that it is private and whose run it is. The person has installed the Kaggle CLI.
- `withdrawal`: `offered` is set to false in `KAGGLE_RECIPES` and the catalog's lifecycle to `retired`. Nothing new starts. A run already sent is followed and brought in while its recipe stays in the list, and takes and records made by it stay as they are.

### comfyui

- `egress`: nothing leaves this computer: only a loopback address is asked, and no recipe is pinned, so nothing runs today.
- `spend`: none, but this computer's own time and power.
- `download`: the model's files, put in place by a person before a recipe could be pinned. None is today, so there is no size to state.
- `withdrawal`: its recipe is taken out of `PINNED_COMFY_RECIPES`. Nothing new starts. A run already started goes on in ComfyUI, which is the person's own program and is not stopped; this service forgets it when it ends.

## The check

`npm run qualify:engine-conformance`: **PASS** at `2f4f558230e54f9035b9c93c7c54706dee338147`, on win32, with the in-process fake and the test files' own stand-ins. No network but loopback, no account, no download, no model and no spend.

Operations compared with the contract: `textToVideo`, `imageToVideo`, `videoEdit`, `transcribe`, `enhance`.

Adapter files not yet registered: none.

| Adapter | Check | Result |
|---|---|---|
| fake | `refusal-sends-nothing` | PASS |
| fake | `unlisted-role-refused` | PASS |
| fake | `limits-held` | PASS |
| fake | `status-parses` | PASS |
| fake | `states-told-as-they-are` | PASS |
| fake | `ended-failure-has-class` | PASS |
| fake | `ref-usable-at-once` | PASS |
| fake | `same-attempt-never-sent-twice` | PASS |
| fake | `uncertain-sends-nothing-more` | PASS |
| fake | `restart-reconciles-without-sending` | PASS |
| fake | `unknown-ref-answered-honestly` | PASS |
| fake | `cancel-never-overclaims` | PASS |
| fake | `artifact-verified` | PASS |
| fake | `corrupt-artifact-rejected` | PASS |
| fake | `diagnostic-bounded` | PASS |
| fake | `location-declared` | PASS |
| fake | `row-before-send` | PASS |
| fake | `ref-before-poll` | PASS |
| fake | `uncertain-row-not-resent` | PASS |
| fake | `continuing-stop-blocks-import` | PASS |
| fake | `corrupt-result-not-imported` | PASS |
| fake, stopped elsewhere | `refusal-sends-nothing` | PASS |
| fake, stopped elsewhere | `unlisted-role-refused` | PASS |
| fake, stopped elsewhere | `limits-held` | PASS |
| fake, stopped elsewhere | `status-parses` | PASS |
| fake, stopped elsewhere | `states-told-as-they-are` | PASS |
| fake, stopped elsewhere | `ended-failure-has-class` | PASS |
| fake, stopped elsewhere | `ref-usable-at-once` | PASS |
| fake, stopped elsewhere | `same-attempt-never-sent-twice` | PASS |
| fake, stopped elsewhere | `uncertain-sends-nothing-more` | PASS |
| fake, stopped elsewhere | `restart-reconciles-without-sending` | PASS |
| fake, stopped elsewhere | `unknown-ref-answered-honestly` | PASS |
| fake, stopped elsewhere | `cancel-never-overclaims` | PASS |
| fake, stopped elsewhere | `artifact-verified` | PASS |
| fake, stopped elsewhere | `corrupt-artifact-rejected` | PASS |
| fake, stopped elsewhere | `diagnostic-bounded` | PASS |
| fake, stopped elsewhere | `location-declared` | PASS |
| fake, stopped elsewhere | `row-before-send` | PASS |
| fake, stopped elsewhere | `ref-before-poll` | PASS |
| fake, stopped elsewhere | `uncertain-row-not-resent` | PASS |
| fake, stopped elsewhere | `continuing-stop-blocks-import` | PASS |
| fake, stopped elsewhere | `corrupt-result-not-imported` | PASS |
| fake, going on elsewhere | `refusal-sends-nothing` | PASS |
| fake, going on elsewhere | `unlisted-role-refused` | PASS |
| fake, going on elsewhere | `limits-held` | PASS |
| fake, going on elsewhere | `status-parses` | PASS |
| fake, going on elsewhere | `states-told-as-they-are` | PASS |
| fake, going on elsewhere | `ended-failure-has-class` | PASS |
| fake, going on elsewhere | `ref-usable-at-once` | PASS |
| fake, going on elsewhere | `same-attempt-never-sent-twice` | PASS |
| fake, going on elsewhere | `uncertain-sends-nothing-more` | PASS |
| fake, going on elsewhere | `restart-reconciles-without-sending` | PASS |
| fake, going on elsewhere | `unknown-ref-answered-honestly` | PASS |
| fake, going on elsewhere | `cancel-never-overclaims` | PASS |
| fake, going on elsewhere | `artifact-verified` | PASS |
| fake, going on elsewhere | `corrupt-artifact-rejected` | PASS |
| fake, going on elsewhere | `diagnostic-bounded` | PASS |
| fake, going on elsewhere | `location-declared` | PASS |
| fake, going on elsewhere | `row-before-send` | PASS |
| fake, going on elsewhere | `ref-before-poll` | PASS |
| fake, going on elsewhere | `uncertain-row-not-resent` | PASS |
| fake, going on elsewhere | `continuing-stop-blocks-import` | PASS |
| fake, going on elsewhere | `corrupt-result-not-imported` | PASS |
| comfyui | `refusal-sends-nothing` | PASS |
| comfyui | `unlisted-role-refused` | PASS |
| comfyui | `limits-held` | PASS |
| comfyui | `status-parses` | PASS |
| comfyui | `states-told-as-they-are` | PASS |
| comfyui | `ended-failure-has-class` | PASS |
| comfyui | `ref-usable-at-once` | PASS |
| comfyui | `same-attempt-never-sent-twice` | PASS |
| comfyui | `uncertain-sends-nothing-more` | PASS |
| comfyui | `restart-reconciles-without-sending` | PASS |
| comfyui | `unknown-ref-answered-honestly` | PASS |
| comfyui | `cancel-never-overclaims` | PASS |
| comfyui | `artifact-verified` | PASS |
| comfyui | `corrupt-artifact-rejected` | PASS |
| comfyui | `diagnostic-bounded` | PASS |
| comfyui | `location-declared` | PASS |
| comfyui | `row-before-send` | PASS |
| comfyui | `ref-before-poll` | PASS |
| comfyui | `uncertain-row-not-resent` | PASS |
| comfyui | `continuing-stop-blocks-import` | PASS |
| comfyui | `corrupt-result-not-imported` | PASS |
| kaggle | `refusal-sends-nothing` | PASS |
| kaggle | `unlisted-role-refused` | PASS |
| kaggle | `limits-held` | PASS |
| kaggle | `status-parses` | PASS |
| kaggle | `states-told-as-they-are` | PASS |
| kaggle | `ended-failure-has-class` | PASS |
| kaggle | `ref-usable-at-once` | PASS |
| kaggle | `same-attempt-never-sent-twice` | PASS |
| kaggle | `uncertain-sends-nothing-more` | PASS |
| kaggle | `restart-reconciles-without-sending` | PASS |
| kaggle | `unknown-ref-answered-honestly` | PASS |
| kaggle | `cancel-never-overclaims` | PASS |
| kaggle | `artifact-verified` | PASS |
| kaggle | `corrupt-artifact-rejected` | PASS |
| kaggle | `diagnostic-bounded` | PASS |
| kaggle | `location-declared` | PASS |
| kaggle | `row-before-send` | PASS |
| kaggle | `ref-before-poll` | PASS |
| kaggle | `uncertain-row-not-resent` | PASS |
| kaggle | `continuing-stop-blocks-import` | PASS |
| kaggle | `corrupt-result-not-imported` | PASS |

| Offer | Machine-checked intake |
|---|---|
| `kaggle-cogvideox-2b` | PASS |

The same files' other tests: 74 of 74 passed.
