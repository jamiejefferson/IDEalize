# Agent Note: notes on a Studio picture, and a new version that changes only what they mark

Status: implemented

JJ set the brief on 2 Dec 2026 and approved the clickable prototype the same day ("yeah the interface is ideal! please go ahead with the build"). This is the first of four steps; sections of a sound, sections of a clip and positions inside a clip follow.

## Problem

A person who wanted one part of a generated picture changed had to describe the part in words and generate again. The model re-made the whole picture, so everything they were happy with changed too. JJ: "the agent needs to then deliver the new version being careful to only change the selected elements".

## Decision

**Marks on the opened picture.** The enlarged view of a picture carries a notes layer (`AssetNotes.tsx`). A click drops a numbered pin and a drag marks an area; each note is typed in a box at its mark. Marks are fractions of the picture (`notes.ts`), drag to a new place, and are listed beside the picture where their text edits in place. A pin stands for the square of `PIN_REACH` (9% of the width) to each side, and the view draws that square.

**The notes travel as one chat message.** Send posts a message through the `send` verb (`session.prompt`, queued). It lists each change with its place in words and ends with `[notes reference_image <artefact id>, change_only X Y W H; …]`. `generate_image`'s description tells the model to pass both through. The grid hides the tag.

**The app keeps the rest, the model does not have to.** `generate_image` gains `change_only`, a list of 1 to 16 areas, valid only with `reference_image`. The model re-makes the whole picture from the original. `keep-outside.ts` then compares the two pictures and keeps the change to the things the areas point at; the stored artefact is that merge as a PNG.

**A mark is a pointer.** The first build cut the change to the drawn rectangle. JJ tried it on a portrait: "the zoning of the comments needs to be more intelligent - you can see that it's only edited within a specific window rather than working out what the prompt referred to"; a note on the hair came back as a band with straight edges. The mask now follows the change: `ffmpeg` brings both pictures to one size, pixels that changed strongly inside an area are the start, and the change is followed through every strongly changed pixel touching them, across the areas' edges. A change that starts nowhere inside an area is left out, so is the small shift a model gives every colour. When there is nothing to follow (no strong change inside any area, or more than half the picture outside the areas changed) the rectangles are used. The tool's description tells the model an area points at a thing and to change the whole thing. The tool refuses before paying when the reference is missing or the computer has no `ffmpeg`.

**A picture added to the chat takes notes too.** JJ, after trying the first build: "i want to be able to do the targetted notes on an image that i've added to the chat if i click to zoom in - not just one i've generated". The chat box (`InputBar.tsx`, an upstream file) raises a cancellable `idealize:open-picture` document event when a thumbnail is clicked, carrying the picture's address, name, place among the attachments and a `send(text)` that sets the draft and submits. `AttachedNotes.tsx`, mounted with the Studio settings strip, cancels the event and opens the notes sheet; its message names the picture `attached:N`, which `generate_image` already resolves to the Nth picture of the latest message. Outside a Studio chat nothing listens and the plain preview opens as before.

**The prompt is folded.** In the enlarged view the prompt sits in a closed `<details>` with its first line beside the label, because a long prompt (a notes message is one) pushed the notes and Send below the window's edge.

**Before and after.** A call with `reference_image` and `change_only` folds to `settings.basedOn`, and the enlarged view of that version offers "Show original".

## Alternatives considered

- **A mask-taking model alone.** fal lists 26 of them. Each still returns a whole picture and none promises the pixels outside the mask, so the local merge is needed either way; with the merge, every image-to-image model already routed works.
- **A separate `edit_image` tool.** It would have repeated `generate_image`'s routing, fallback, paid-model question and background jobs.
- **Notes on a picture already sent in the chat.** The Studio grid does not show sent pictures, so there is nothing to click; showing them is a separate piece of work.
- **A picture with the marks drawn on it as the attachment.** The marks would have reached the model as content to reproduce.

## Consequences

- The bundled `ffmpeg` needs `scale`, `format`, `split` and PNG support. The comparison and the merge are computed in the tool, with its own PNG reading and writing, so no image library is added.
- The shape depends on the model: it follows what the model changed, so a model that changes only part of the thing delivers only that part, and a model that repaints most of the picture falls back to the rectangles.
- A change that touches the pointed-at thing and runs on into its surroundings is followed into them; nothing tells the two apart without a model that names objects.
- A version made from notes is always a PNG at the original's size, whatever the model returned.
- A change the model places outside the marked area is discarded, so a note on something larger than its mark gives a cropped change. The pin's square is drawn for that reason.
- Proof: `packages/idealize/ui-gallery/proof/gallery-proof.mts` drops a pin and an area in a browser, sends them through the real tool twice. With a model that repaints everything it fails unless 0 pixels differ beyond the marks' reach. With a model that changes a disc wider than its mark and shifts every other colour by 3, it fails unless the whole disc arrives and 0 pixels differ beyond it.
