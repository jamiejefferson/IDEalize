# Agent Note: the 3D view fills its space, and Studio holds a default for each job

Status: implemented

## Problem

JJ installed the first build with separate Studio and 3D chat models and could not find where to choose them. The 3D view showed the model as a speck, hid the chat and scattered its buttons. The speck came from the camera: it framed everything in the file, and a scene's floor was 54 m wide under a 4.8 m car.

## Decision

**Models holds one default each for Studio's chat, pictures, video and sound** (JJ, 14 Dec 2026), and Studio's chat model is separate from Chat's. A model picked inside a chat stays in that chat unless the person applies it to every Studio chat.

**The Studio message box names both models**: "Made by" for the picture, video or sound model, "Chat with" for the chat model. A note of 24 Nov retired the second so that one model was named; this reverses it.

**The camera frames the model and leaves out its set.** A part counts as the set when it is three times the size of everything else and is either a thin sheet or a box round the rest, or 1.5 times the size and named as a floor or backdrop. `model-frame.ts` holds the rule without any graphics, so it is tested directly.

**Notes leave with the next message.** `InputActions.enclose` stands something beside the draft: it shows in the card, lets Send work with nothing typed, wraps the outgoing text, and returns if the host refuses the message.

## Consequences

- Studio chats made before this build have no record of their default, so a later change to every Studio chat skips them.
- Unsent notes hold the version of the model they were left on. The actions that replace the model wait until the notes are sent.
- A slash command leaves the enclosure where it is.

## Alternatives considered

- **Sending notes from a panel of their own.** It gave the view a second Send beside the message box.
- **Leaving out parts by name alone.** Scenes name their floors "Plane" and "Cube".

## Proof

`ui-gallery/proof/model-view-proof.mts` runs the built app headless on a blank home with a stand-in for Blender and for the chat provider. It checks the stage's size, the column, pins that follow a turning model, one Send for the notes, the timeline and the narrow window.
