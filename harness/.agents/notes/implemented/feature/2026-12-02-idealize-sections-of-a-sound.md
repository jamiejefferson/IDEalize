# Agent Note: Sections of a sound

Status: implemented

## Problem

A person could change part of a picture in Studio by marking it and writing a note (the notes on a picture, 2 Dec 2026). A sound had no such route: it played in its tile, and asking for a change re-made the whole sound from the prompt. JJ's brief for asset notes covers sound too: mark points and sections on the timeline, write a note on each, and "the agent needs to then deliver the new version being careful to only change the selected elements".

## Decision

**A sound opens.** A sound tile opens an enlarged view with its waveform, a playhead and the same notes column pictures have. A drag along the waveform marks a section, a double-click drops a point note, `N` drops one at the playhead. Send posts one message that lists the notes and ends with `[notes reference_audio ID, change_only S E; S E]`, the times in seconds. A point note becomes the two seconds around it.

**A tool of its own, `edit_sound`.** `generate_audio` makes a sound from words; changing part of one needs the sound sent, a model that takes a region, one generation per section and a join afterwards. That is a different job with different inputs, so it is a separate tool (`gen-tools/src/edit-sound.ts`) and `generate_audio` keeps its shape.

**The model hears the sound, the app keeps the rest.** Each section goes to a model that rewrites a time region of a sound it is given, so the new part continues from what comes before it. No model is trusted to leave the rest alone: after each section `ffmpeg` takes the re-made audio inside the section and the original's audio everywhere else, with a crossfade of at most 0.08 s at each join. The result is a WAV, so the kept audio is stored without loss.

**Which model.** fal's `audio-to-audio` category mixes the endpoints that rewrite a section with many that do other jobs, and the catalogue does not say which is which. The category is listed with `only: 'inpaint'`, and the tool asks each candidate for its inputs and takes the first that names a start and end pair. The seam carries the region under neutral names and the queue adapter moves it under the endpoint's own.

## Alternatives considered

- **Make a new sound of the section's length from words alone and join it in.** It needs no new model category. The new part would not know the tempo, key or texture around it, so a change to music would land as a cut to a different piece.
- **A `change_only` parameter on `generate_audio`, as pictures have on `generate_image`.** A picture edit is one generation whatever the marks; a sound edit is one per section on a model the picture path never uses, and the routing in `generate_audio` (speech against music, the person's stored choice) does not apply to it.
- **List all of `audio-to-audio`.** The Sound model picker would gain about forty endpoints that make nothing from a prompt.
- **Ask the model to return only the section.** The endpoints return the whole sound; the join reads either.

## Consequences

- One generation is paid for per section. The person is asked once per model, as for any paid generation.
- A model picked as the Sound model that only changes a sound is passed over for a new sound, in words about sound.
- The request shape comes from fal's published schemas and no paid call has been made. The first real run decides whether the region names and the data-URL upload hold.
- The join is proved with the bundled `ffmpeg` on generated tones: the length is kept, and 0 of 336,922 samples away from the section differ.
- Sections of a clip and positions in a clip are the next two steps and reuse the notes column and the tag.
