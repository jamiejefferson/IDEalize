# Agent Note: Studio and 3D have chat models of their own, and Google connects directly

Status: implemented

## Problem

A picture edit failed in Studio on 14 Dec 2026 and the chat then stopped. Four faults met in one chat.

- The picture had been renamed in Finder, so its record pointed at no file.
- The chat's model was `openai-codex/gpt-5.6-sol`, taken from a stored entry (`idealize-activity-pills.models.gallery`) that no screen shows any more. 3D fell back to Chat's default.
- Codex answered "The usage limit has been reached", which the shared classifier did not read as a quota failure, so the router never stepped in.
- Edits for Nano Banana 3 on fal went to its `segment` endpoint, the first relative that takes a picture.

JJ also had a Google account with credit and no way to make pictures with it.

## Decision

**Studio and 3D each store a chat model, and neither reads Chat's** (JJ: "this should be independent of the chat view. both in studio and in 3d"). With nothing chosen, the router picks from the connected models. Studio's model only writes the brief for an image, sound or video model, so the pick is a light one that sees pictures. 3D's is scored for hard coding work. The Models pane shows both, and says when the app chose.

**A setting that cannot be read stops the launch.** Starting anyway would run the chat on whatever the agent defaulted to, which is the fault being fixed.

**One Google key connects chat and pictures.** The media row takes the chat route's id and credential name, the way OpenRouter's does. The adapter uses the Interactions API, which Google's own picture guide uses, and asks Google to store nothing.

**A moved file is found by its content.** The artefact store looks in the record's own media folder for the same size and SHA-256.

**An edit prefers an endpoint named `/edit`**, and endpoints with one fixed job come last.

## Consequences

- The model an old build stored for a Studio brain no longer decides anything. A person who wants it back picks it on the Studio chat row.
- Chats already open keep their model; the settings apply to new ones.
- Google bills each picture to the person's own account, and refuses pictures until billing is on.
- The table of Google's settings and prices has to be edited when Google changes them. A model missing from it still works, without settings or a price.

## Alternatives considered

- **Reading the old `gallery` entry as Studio's setting.** It would have kept JJ on a heavy model chosen on a screen that no longer exists.
- **Following Chat until a person chooses.** 3D did this, and JJ ruled it out.
- **Google through pi-ai's image provider.** The library ships one for OpenRouter only.
- **Compiling in Google's model list.** Only settings and prices are, because the live list carries neither.

## Proof

Package tests cover each fault with the message or file state that caused it. The Google adapter was run against the live address with an invalid key: the connection check, the model list and a picture request each reported the key as refused. No picture has been made through it, because no working key was available.
