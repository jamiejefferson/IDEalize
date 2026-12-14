# @idealize/gen-tools

The generation toolset and the media agent presets that compose it. `@idealize/gen-tools/tools` registers `generate_image`, `generate_video`, and `generate_audio` — the Consumer role of the `ctx.generation` seam — and the package root seeds the Gallery, Sound Stage and Video agent presets whose compositions carry only that toolset (AC-06). The same composition is the rule for every brain confined to generating spaces: `mediaCompositionFor` builds it, and `@idealize/activity-pills` applies it.

## The tools (`@idealize/gen-tools/tools`, composed from a media agent preset)

Each call routes one task by capability, never by hard-coded model id:

1. The tool's media preset (`images` / `motion` / `sound` from `@idealize/generate`) supplies `taskIntent` and `requiredCapabilities`; `ctx.generation.compatible()` filters the catalogue.
2. Zero compatible models is the BRN-09 unavailable state: the call fails with the seam's recovery sentence (for `generate_video` this is the live state of the OpenRouter catalogue, which serves no video models).
3. The stored preset→model choice (the `models` map of the `idealize-activity-pills` settings section) picks among the candidates. A stored choice absent from the candidates is passed over for the first compatible entry: the stored value stays untouched, the session logs `generation/rerouted` (ignorable), and the tool result carries the same notice.
4. The result's outputs are committed through `ctx.artefacts` — bytes under the project's media folder for the kind (`<project>/Images/` by default; the `idealize-artefacts` settings section names the folders), durable record, `artefact/created` — and the canonical value reports each artefact's id, media type, absolute and project-relative path, byte count, and sha256. A generation failure appends `artefact/failed` carrying the adapter's `GenerationError` message (MOD-05) and fails the call.

Beyond `prompt`, each tool takes the settings its media kind uses: `generate_image` takes `aspect`, `count` and `reference_image`, `generate_video` takes `duration_s` and `reference_image`, and `generate_audio` takes `duration_s` and `lyrics`. `reference_image` is a picture the generation starts from (JJ, 8 Sep 2026: "I tried to use an image created by another agent as a reference when creating a video"): an artefact id, which `ctx.artefacts` resolves whatever chat made it, or a path under the project (`Images/2026-09-08_ab12cd34.png`, relative or absolute). `resolveReferenceImage` reads the bytes and attaches them to `GenerationRequest.attachments` as `{mediaType, data}`; the fal queue adapter sends them as `image_url` and moves a `text-to-video` request to its `image-to-video` sibling. The provider never sees the reference as a setting; the artefact record keeps it under `reference_image` so the enlarged view can say where a picture came from. A path that resolves outside the project (as the filesystem has it, so a project under a symlink admits its own files and a symlink pointing out does not), a missing file no stored picture accounts for, an extension other than png, jpeg, webp or gif, or an artefact that is not an image is refused before any generation, with the cause in the tool error. `lyrics` is the words a music model sings, with structure tags such as `[verse]` and `[chorus]` allowed; a call that leaves it out asks for instrumental audio, and the fal queue adapter fills the field fal's music endpoints require with `[instrumental]`. All three take `options`, an open object of the model's own inputs under their wire names (`resolution: "1080p"`, `camera_fixed: true`), which the queue adapter sends through unchanged and coerces to the endpoint's schema; `scalarOptions` refuses a value that is not a string, number or boolean at the model boundary. `generate_image` also takes `change_only`, the areas of the reference picture a person marked in Studio (JJ, 2 Dec 2026: "the agent needs to then deliver the new version being careful to only change the selected elements"): 1 to 16 objects `{x, y, w, h}` as fractions of the picture, valid only with `reference_image`. The model re-makes the whole picture; `keepOutside` (`keep-outside.ts`) then keeps the change to the things the areas point at. An area is a pointer (JJ, 2 Dec 2026: "the zoning of the comments needs to be more intelligent - you can see that it's only edited within a specific window rather than working out what the prompt referred to"). `ffmpeg` brings both pictures to RGBA PNGs of the original's size, with a copy of each at most 384 pixels on its longest side. `changeMask` compares the copies: pixels that changed strongly inside an area are the start, and the change is followed through every strongly changed pixel touching them, across the areas' edges. "Strongly" is 18 of 255 in one colour channel, or three times the middle difference outside the areas plus 8 when that is larger, so a model that shifts every colour a little is not read as changing everything. The found shape is grown by 2 pixels and faded over 3, then `mergeThrough` blends the re-made colours through it; a pixel the mask leaves at 0 is the original's own, and the original's transparency is kept. When nothing changed strongly inside any area, or the followed change covers more than half of the picture outside the areas, the areas' rectangles are used. The stored artefact is the merge as a PNG. A model given several notes can make some and skip one (JJ, 4 Dec 2026: "only two got actioned"), so the result is checked twice. `changeMask` gives an area with no strong change inside it the change found within half its width and height beside it (`BESIDE_REACH`, at least `BESIDE_LEAST` pixels), and names an area with none there either; `unchangedNotice` puts that in the tool result, and says nothing when the model moved the whole picture by 18 of 255 or more. Counting pixels cannot tell whether a note was made well, so the chat's own model judges it (JJ, 4 Dec 2026: "use the studio model or a decision model to check the output and if its not right, then say that and go fix it"). The decision model reads text only, so the check goes to the chat's model: when it takes pictures, `checkSheet` draws one row per area, the original beside the result, the sheet is stored through `attachments.saveImage` and returned as an image block, and `checkGuide` tells the model to compare each row with its note, call again for a missed note alone (twice more at most) and report to the person only what its row shows. A model that takes no pictures gets the pixel check alone. The tool refuses before paying when the reference is missing or the computer has no `ffmpeg`. The description teaches the model the `[notes reference_image ID, change_only X Y W H; …]` tag Studio's notes end with, where ID is an artefact id or `attached:N` for a picture sent with the message. Every setting given travels under its own name in `GenerationRequest.settings` (a named parameter wins over an `options` entry of the same name) and is recorded on the artefact.

A picture renamed or moved inside its folder still works as a reference, by its id or by the path it was saved under: the artefact store finds the file by its content ([`locate`](../artefacts/README.md#records-and-bytes)). `edit_sound` and `edit_video` find their files the same way. When the chosen model takes no picture, `closestModel` looks for its nearest relative that does, prefers an endpoint whose id ends in `/edit`, and leaves endpoints that do one fixed job (`segment`, `upscale`, background removal) until nothing else is left.

The composer appends the settings strip's choices to the message as a bracketed tag such as `[aspect 16:9, duration 8, resolution 1080p, generate_audio false]` or `[3 images]`, and each tool's description tells the model to strip the tag from the prompt and map it: `aspect X` to `aspect`, `duration N` to `duration_s`, `N images` to `count` (image tool only), and every other `name value` pair to `options.name`, a numeric value as a number and `true`/`false` as a boolean.

`run_in_background: true` (advertised while `enableRunInBackground` is true, the default) runs the generation as `ctx.jobs` work of kind `generation` and returns `{kind: 'background', jobId}`; the artefacts commit inside the job. UI render intent: `generic` cards (the pending card titles the prompt; the artefact itself renders through `@idealize/artefacts`' transcript node).


## What a generation can spend

A generation charges the person's own provider account, so `src/paid.ts` bounds it. One call may ask for at most 8 items (`MAX_COUNT`), 60 seconds of video or 300 seconds of audio (`MAX_SECONDS`); the provider inputs passed through `options` count under their own names, and a call over a cap fails before anything is sent.

The first paid generation of a launch that nobody typed a request for waits for the person's yes in that chat, through the approval prompt, naming the model and its price. A model counts as paid unless the catalogue states a price of zero. Calls in flight share one question. A yes holds until the app restarts; a no is not remembered and the agent is told to explain itself. A turn the person typed in does not ask: `ASK_WHEN_PERSON_TYPED` is the switch to ask anyway. A chat on Full access runs without asking, because its approval policy answers every request with no. The caps still hold there.

## Preset seeding (package root, `idealize-gen-tools` row)

On mount, when the roster holds none of `gallery`, `soundstage` and `video`, all three are written into the user preset root (`$DSH_HOME/.agent-presets`, or `root` from config): a persona row, the `@idealize/gen-tools/tools` row, and `@deepseek-ai/dsh-tool-jobs` for collecting background generations — no shell, filesystem, web, or delegation rows. `video` is Motion's agent (the space table's `agentPreset`), added 7 Sep 2026 after a Video brain created from the Brains pane composed no `generate_video` tool and the model reached for a third-party CLI instead. A root already holding any of the ids is left untouched, so deleting one respects the deletion (the `@idealize/activity-pills` rule); an install seeded before Video existed gains it through the repair pass below, once a Video brain is created there.

Each agent carries a `space` and a `duty` sentence naming its tool and where the result lands; its persona is `mediaPersona(name, [duty])`: the name line, the duty, the reporting line, and the shared voice line.

## The rule: a brain confined to generating spaces composes the generation toolset only

The space owns the tools; the brain owns the model and the instructions (JJ, 7 Sep 2026). Two pure functions state the rule for `@idealize/activity-pills`, which owns the create, save and startup paths that apply it:

- `mediaCompositionFor(spaces, name, instructions)` — when `spaces` is non-empty and every one declares the `media` composition in `@idealize/spaces`' table, the generation-only composition text whose persona is `instructions` when non-empty, else `mediaPersona(name, duties)` over the duties of the media agents serving those spaces in table order (a brain named Retro placed in Images reads "You are the IDEalize Retro agent … You create still images … with the generate_image tool …"). `undefined` for a brain that also works in Chat or Terminal, or in no space: those derive from the shipped `standard` preset.
- `isGenerationOnlyComposition(text)` — true when the composition is a row list carrying the `@idealize/gen-tools/tools` row whose plugin names are all within `GENERATION_ONLY_PLUGINS` (`dsh-persona`, `@idealize/gen-tools/tools`, `dsh-tool-jobs`, `dsh-agent-instructions`). Text the loader's YAML dialect cannot parse is not generation-only.

`activity-pills` applies these on create (a brain placed in generating spaces gets `mediaCompositionFor`), on save (a brain moved into generating spaces is rewritten with it, keeping its instructions; a brain moved out derives from `standard` again, keeping its instructions), and at startup, where a repair pass rewrites every preset under the user root whose spaces all generate but whose composition is not generation-only, keeping its persona and logging one line per repaired preset. `mediaAgentsBySpace()` throws when a generating space names no media agent, so the two tables cannot drift.

## Configuration

| Row | Field | Default | Meaning |
|---|---|---|---|
| `idealize-gen-tools` | `root` | `$DSH_HOME/.agent-presets` | Preset root the media agents are seeded into. |
| `@idealize/gen-tools/tools` | `enableRunInBackground` | `true` | Advertise and accept `run_in_background`. |

## Model Experience

### The three tool definitions

#### What the model sees

Three schemas — `generate_image` (`prompt`, `aspect`, `count`, `reference_image`, `options`), `generate_video` (`prompt`, `duration_s`, `reference_image`, `options`) and `generate_audio` (`prompt`, `duration_s`, `lyrics`, `options`) — each gaining `run_in_background` while `enableRunInBackground` is true. Each description carries the settings-tag mapping above, so the model reads the composer's trailing tag as arguments, and the two picture tools describe `reference_image` as "an artefact id from a previous generation (any chat of this project), or a path under the project", so a model handed an id from another chat's result knows to pass it rather than reach for a file tool it does not have. They join the catalogue of generating sessions only, because the registration lives in the media agent preset compositions (and in every brain confined to generating spaces) rather than the host composition.

The `count` and `duration_s` descriptions name their caps. A refusal over a cap and a refused paid generation reach the model as a tool error in plain words, telling it to explain itself to the person.

#### Token effect

Fixed schema cost per visible tool on every request of a media agent session; ordinary chats pay nothing.

#### KV Cache effect

Prefix-stable while the definitions and their visibility are unchanged. Flipping `enableRunInBackground` rewrites all three descriptions and invalidates reuse from that point.

### Tool results

#### What the model sees

A foreground call returns one line per stored artefact: `<mediaType> artefact <id> (<bytes> bytes, <backend>/<model>) at <absolute path>`. A routing fallback prepends `the stored <preset> model <backend>/<model> is unavailable; this task ran on <backend>/<model>`. A background call returns `started background generation job <id>`, whose outcome the model collects with `job_output`. Failures surface as the adapter's `GenerationError` message, or `no compatible <artefact> generation model is available.` plus the seam's recovery sentence.

#### Token effect

Small and fixed-shape per artefact; the generated bytes never enter the request. A multi-output generation adds one line per output.

#### KV Cache effect

Append-only: results follow the reusable request prefix and do not invalidate existing entries.
### `edit_sound`: change marked sections of a sound

A person opens a sound in Studio, drags along its waveform to mark sections and writes a note on each (JJ, 2 Dec 2026: "the agent needs to then deliver the new version being careful to only change the selected elements"). The message ends with `[notes reference_audio ID, change_only S E; S E]`, and the tool's description tells the model to call `edit_sound` with that id and one `{start, end, prompt}` per pair, the prompt written from the note of the same number.

The tool (`src/edit-sound.ts`) reads the sound's length, sample rate and channels with `ffmpeg -i`, checks the sections (1 to 8, each at least 0.2 s, cut to the sound's length, each with its own prompt), and looks for a model that can rewrite a time region. `ctx.generation.compatible` lists the connected models that take a sound; they are ordered by `sectionModelRank` (the full-size model, then the one made for the call's `kind`, untuned `base` variants last) and the first six are asked for their inputs. The first whose inputs name one of `SECTION_FIELD_PAIRS` (`mask_start_seconds`/`mask_end_seconds`, `mask_start`/`mask_end`, `start_time`/`end_time`) serves the call. With none, the call is refused before anything is paid for, in words that say connecting fal.ai adds one.

Each section is one generation: the sound as it stands is copied to AAC, attached to the request, and the section travels as the neutral settings `section_start_s` and `section_end_s`, which the queue adapter moves under the endpoint's own names. The model hears the whole sound, so the new part continues from what comes before it. `spliceArguments` then has `ffmpeg` take the re-made audio inside the section and the original's audio everywhere else, with a crossfade of at most 0.08 s at each join that takes no time out of the result. A model that returns only the new part is read from its start. The next section is sent, and joined, from that result. The stored artefact is a 16-bit WAV at the original's sample rate, so the kept audio is stored without loss; its record carries the prompt, `reference_audio` and the sections.

Measured with the bundled `ffmpeg` on two 6 s tones: the result has the original's 529,200 samples, 0 of 336,922 samples further than 0.09 s from a 2 s to 4 s section differ from the original, and all 160,522 samples inside it are the re-made sound's.

### `edit_video`: change marked sections of a clip

A person opens a clip in Studio and marks it two ways: a drag along the filmstrip marks a section, and a click on the picture points at one thing at one moment. Each mark takes a note. The message ends with `[notes reference_video ID, change_only S E; S E X Y W H]`, and the tool's description tells the model to call `edit_video` with that id and one `{start, end, prompt}` per group, adding `area` when the group carries the four numbers of a place in the picture.

The tool (`src/edit-video.ts`) reads the clip's length, frame size and frame rate with `ffmpeg -i` and checks the sections: 1 to 4, each 0.4 s to 10 s, cut to the clip's length, each with its own prompt. `ctx.generation.compatible` lists the connected models that take a clip, and `clipModelRank` picks one: Kling 4 first, a model that shrinks or shortens what it is given last. With none, the call is refused before anything is paid for.

Each section is one generation:

1. **Cut.** `sentSpan` widens the section about its middle to at least 3.2 s, the shortest clip the editing models accept. `cutArguments` cuts that piece without its sound, grown to 720 px on its shorter side when the clip is smaller. The whole piece is re-made and put back. The first build put back only the section's frames out of it, and a model that moved a thing from the piece's first frame then met the original part-way through: the dissolve showed the thing twice, see-through (JJ, 4 Dec 2026, the "replicated rabbit").
2. **Re-make, held at both ends.** The piece is attached to the request with the section's prompt. `heldMoments` and `heldFrameArguments` write the clip's own frame at each end of the piece that meets the clip, and the request carries them as `first_frame_url` and `last_frame_url`; the queue adapter gives them the endpoint's names (`start_image_url` and `end_image_url` on Kling 4) and leaves out one the endpoint has no field for. An end of the piece that is an end of the clip is left free. On 4 Dec 2026 Kling 4's edit returned first and last frames at 33 to 35 dB of the frames it was told to hold, against 24 dB between two frames of the clip 3 s apart. The queue adapter uploads the piece and the frames to the service's storage and sends their addresses.
3. **Compare, when the note points at a place.** `compareArguments` writes the original's frames and the re-made ones at 384 px. `frameMasks` runs the picture comparison on each pair: the change that starts at the marked place is followed through every strongly changed pixel touching it, and each frame's mask is joined with its neighbours' so the edge does not flicker. Each frame also starts from where the change was in the frame before, so a thing that moves out of its mark is followed. A frame with no change at the place keeps the original.
4. **Join.** `joinClipArguments` brings what came back onto the clip's own frames (stretched to the piece's length, at the clip's frame rate and size), lays it over the original through the masks when there are any, and dissolves over six frames at each join with `xfade`, which takes no time out of the result. `joinFrames` puts each dissolve inside the piece, over the frames nearest the end the model was told to hold, so the two pictures it blends show the same thing. The sound is the original's, copied.
5. **Check.** When the chat's model takes pictures, the result carries a sheet: for each section, four frames of the original above the same four moments of the result (`checkMoments`, `frameArguments`, `clipSheet`), stored as a JPEG. `clipCheckGuide` tells the model to compare each pair with its note, to look for a thing shown twice or a jump from the first frame, to call again for a section that was not made (twice more at most), and to tell the person which notes were made (JJ, 4 Dec 2026: "use the studio model or a decision model to check the output and if its not right, then say that and go fix it").

The next section is cut, compared and joined from that result. The stored artefact is an H.264 MP4 written by the Mac's hardware encoder, and its record carries the prompt, `reference_video` and the sections.

Measured with the bundled `ffmpeg` on an 8.04 s, 1920x1080, 24 fps clip, with a stand-in model that returns the piece at 30 fps and 1280x720, shifted in brightness, with a red square added mid-frame: the result keeps all 192 frames and its sound for a section in the middle, at the start and at the end. Frames outside the section measure 47.7 to 47.9 dB against the original (they are compressed once more). Inside a pointed section the top-left quarter of the picture measures 48.9 dB, against 36.0 dB when the section is not pointed, and the square is there.

On 4 Dec 2026 two pieces re-made by Kling 4's edit with their ends held (2.0 to 5.2 s, and 4.8 s to the end, of an 8.04 s, 1280x720 clip) were joined by this code: the result keeps its 8.04 s and its sound, and the twelve frames around each join show one rabbit where the first build showed two see-through ones. The same day a picture-to-video model given the same frames (Gemini Omni Flash 1.1) drew new rabbits and returned a last frame at 26 dB of the one it was given, so sections are not re-shot from a still.

## Known Limitations and Deferred Work

- **`edit_video` has run on no real model.** The request shape is read from fal's published input schemas for its clip-editing endpoints (4 Dec 2026); no paid call has been made.
- **Every frame of the result is compressed once more**, the ones outside the sections included. They measure about 48 dB against the original in the proof above.
- **A section's length is fixed.** A note that asks for a moment to last longer cannot change the clip's length; what comes back is stretched to the length sent.
- **The place a note points at is compared frame by frame at 384 px.** A change the model makes elsewhere in the picture is dropped, and a thing that moves a long way from where it was marked is followed only while its change stays connected.
- **`edit_video` needs a Mac's hardware H.264 encoder**, the one encoder for moving pictures in the bundled `ffmpeg`. It runs in the foreground only, and a failing model is not handed on to the next one.

- **`edit_sound` has run on no real model.** The request shape is read from fal's published input schemas for its audio-inpainting endpoints (2 Dec 2026); no paid call has been made, so how well a re-made section sits in real music is unknown.
- **`edit_sound` sends the whole sound as a data URL** in the request body. A long sound costs its AAC size on the wire, and fal's limit for one is not stated.
- **`edit_sound` runs in the foreground only**, one generation per section, and a failing model is not handed on to the next one.
- **A result is a WAV**, about 10 MB a minute in stereo at 44.1 kHz. The bundled `ffmpeg` writes no smaller lossless format.

- **The background path is exercised at the gating level only** (missing job service, disabled config); a full background generation through a live agent-owned job awaits the Gallery UI slice's assembled coverage.
- **Only the first-compatible fallback is implemented** — no cost- or quality-ranked routing; the compatible catalogue's order is registration order.
- **The tools are absent from `docs/tool-catalog.md`**: the generator globs `packages/*/tool-*`, and this package's tools live behind a subpath export of an `@idealize` package, so the schemas above have no anchored catalog section to link.
- **A reference image reaches the provider as one attachment, whole.** The bytes travel base64 in the request body; a large source picture (tens of megabytes) costs that much on the wire and the tool does not downscale it. An image model on the OpenRouter adapter receives it as a content part, which the model may treat as context rather than as a source picture.
- **Multi-output generations store every output**, and `count` asks fal for that many (`num_images`); a provider with another name for it ignores the setting and returns one.
