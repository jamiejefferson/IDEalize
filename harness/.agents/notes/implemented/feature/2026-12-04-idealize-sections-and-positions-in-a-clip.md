# Agent Note: Sections and positions in a clip

Status: implemented

## Problem

A person could change part of a picture and part of a sound in Studio by marking it and writing a note. A clip had no such route: asking for a change re-made the whole clip from its prompt, with a different take of everything. JJ's brief for asset notes names clips twice: sections of a clip, and positions in a clip (a moment and a place in the picture), and for both "the agent needs to then deliver the new version being careful to only change the selected elements".

## Decision

**A clip opens with a filmstrip.** A clip tile opens an enlarged view with the clip, a filmstrip timeline and the notes column pictures and sounds have. A drag along the filmstrip marks a section. A click on the picture pauses the clip and drops a pin at that moment and place. With a section selected, a click on the picture points at one thing inside it. Send posts one message that ends with `[notes reference_video ID, change_only S E; S E X Y W H]`.

**A tool of its own, `edit_video`.** As with sound, changing part of a clip is a different job from making one: the clip is cut, a piece is sent, and what comes back is put between the original's frames. `generate_video` keeps its shape.

**The model sees a piece, the app keeps the rest.** fal's clip-editing models take a whole clip and an instruction, and none takes a time range. So the app cuts the section out with a little around it (at least 3.2 s, the shortest they accept), sends that, and uses only the section's frames from what comes back. `ffmpeg` joins them between the original's frames with a six-frame dissolve at each join that takes no time out, and copies the original sound.

**A place in the picture is a pointer, as for pictures.** None of the instruction-led models takes a mask, and the mask-led ones erase or inpaint without following an instruction as well. So the place goes to the model in words, and afterwards each re-made frame is compared with the original frame by the code pictures use: the change that starts at the marked place is followed through its own shape, and everything else in the frame stays the original's. Masks of neighbouring frames are joined so the edge does not flicker.

**Files are uploaded.** A clip of a few seconds is several megabytes. The queue adapter uploads a clip or a sound to the service's storage, the way fal's own client does, and sends its address; a data URL is the fallback.

## Alternatives considered

- **Send the whole clip and ask the model to change one part.** It needs no cutting. The models accept 8 to 30 s at most, bill by the second, and re-render every frame, so the rest of the clip would change.
- **Cut and join without re-compressing the frames outside the section.** Copying those frames untouched needs cuts on key frames and one set of encoder settings across the join; a re-made section from another encoder breaks both. The whole result is compressed once more at a high quality setting instead, and the proof measures what that costs.
- **A fixed soft-edged box around the pin.** It is one filter. JJ rejected the same thing for pictures on 2 Dec ("it's only edited within a specific window rather than working out what the prompt referred to"), and a thing in a clip moves.
- **A mask-led model for positions** (`ltx-2.3-quality/inpaint`, `bria/video/erase/mask`). They need a mask drawn for every frame before the model runs, which means tracking the thing first, and they follow an instruction less well.
- **Let a section change length.** The brief's prototype says a timing note moves everything after it later. The sound would need the same cut, and no editing model returns a requested length reliably. Left for its own step.

## Consequences

- One video generation is paid for per section, on a piece of at least 3.2 s. The person is asked once per model.
- Every frame of the result is compressed once more. In the proof the frames outside a section measure about 48 dB against the original.
- A model picked as the Video model that only edits a clip is passed over for a new clip, in words about clips.
- The request shape and the upload route come from fal's published schemas and client, and no paid call has been made. The first real run decides whether they hold.
- The result needs the Mac's hardware H.264 encoder, which the bundled `ffmpeg` has had since 1.0.38.
