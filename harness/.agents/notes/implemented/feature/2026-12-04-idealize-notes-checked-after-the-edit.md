# Agent Note: Notes on a picture are checked after the edit

Status: implemented

## Problem

JJ marked three notes on a picture in 1.0.40: birds in the sky, rabbits in the grass, a robot on the path. The result held the birds and the rabbits. The chat reported all three as made (JJ, 4 Dec 2026: "only two got actioned").

The merge keeps a change that starts inside a marked area and the original everywhere else. Nothing changed inside the robot's area, so nothing was kept there, and the tool result gave the chat's model an artefact id and no more. That model never saw the picture, so it repeated its own prompt back as the outcome.

## Decision

**The chat's model looks at the result.** When the chat's model takes pictures, the tool result carries a sheet with one row per marked area: the original on the left, the result on the right, each showing the area with half its size again around it. The words beside it tell the model to compare each row with its note, call again for a missed note alone with the new picture as the reference, try twice more at most, and tell the person which notes were made and which were not.

**A pixel check backs it.** An area with no strong change inside or beside it is named in the result's notice, with the same instruction. It also serves a chat whose model takes no pictures. It claims nothing when the model moved the whole picture, because then it cannot tell.

**A change set down beside its area is kept.** A model asked to add a thing can place it next to the box. An area with no change inside it takes a change found within half its width and height of it.

## Alternatives considered

- **The decision model (Jev) as the checker.** JJ offered it. Its endpoint takes a text state and answers closed questions about it; it takes no picture.
- **The tool checks and retries by itself, with a vision model of its own.** One call would return the finished picture. The tool holds one prompt for the whole picture and no note per area, and it has no vision model: the chat's model is the one the person chose and pays for. The retry stays with the chat, which holds each note's words.
- **The pixel check alone.** It was built first. It can say an area did not change; it cannot say a robot was drawn as asked.

## Proof

On JJ's two meadow pictures the pixel check names area 3, the robot. The sheet drawn from them shows birds in row 1, rabbits in row 2 and an unchanged path in row 3. No run through a live chat model has been made.

## Clips, the same day

JJ's first live clip edits (1.0.40) showed a see-through second rabbit, and a follow-up note to remove it changed nothing.

**Cause.** The piece sent to the model was longer than the section, and only the section's frames were put back. The model moved the rabbit from the piece's first frame, so at the section's start the re-made rabbit was already elsewhere, and the six-frame dissolve showed both. The second note went through the same join with the ghost already in its starting clip, and nothing looked at the outcome.

**Decision.** The whole piece is re-made and put back, and the model is told to open and close on the clip's own frames at each end of the piece that meets the clip. Each dissolve lies inside the piece, over frames the model was told to hold. A pointed change is followed from frame to frame, so a thing that moves out of its mark is still taken. The chat's model gets four frames of each section before and after, with the instruction to retry a note that was not made.

**Alternative tried and dropped: re-shoot the section from a still.** A picture-to-video model continues from the original frame, so its first frame matches by construction. On JJ's clip Gemini Omni Flash 1.1 drew new, larger rabbits and returned a last frame at 26 dB of the one it was given; Kling 4's edit, held at both ends, kept the scene and returned 33 to 35 dB at both.

**Cost of the decision.** A section shorter than 3.2 s now changes 3.2 s of the clip, because the piece is put back whole.

**Proof.** Four paid generations on JJ's clip (JJ approved the spend). The two held pieces were joined into the original by the new code: 8.04 s and the sound kept, and the twelve frames around each join show one rabbit. The interface changes (a grip on the playhead, the note box's width, a short section widened) are covered by the gallery's client specs. No run through the installed app has been made.
