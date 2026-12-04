# Agent Note: People, a sign-in that lists a person to everyone else and carries notes between them

Status: implemented

JJ asked for it on 2 Dec 2026 and ruled on its three rules the same day: the sign-in sits in the People tab, signing in makes a person visible to everyone, and anything that arrives is a notification that no agent sees or acts on.

## Problem

IDEalize had no accounts. A chat's agent could send a note to another chat on the same machine and to nobody else, so two people who both use IDEalize passed work to each other through other tools. The only route off the machine was the Telegram remote, which reaches the person's own phone.

## Decision

**A new package, `@idealize/people`, over the Supabase project the feedback row already names.** Three tables hold profiles, notes and blocks, with row-level security as the only access rule: every signed-in person reads the directory, a note is readable by its sender and recipient, and a person writes their own rows only. A public storage bucket holds one JPEG per person.

**Sign-in is a code sent by email.** The function `people-request-code` asks Supabase Auth for its own one-time code and emails it through the Resend account the website's download code already uses. The app exchanges the code at Auth's verify endpoint, so the function never holds a session. The refresh token is the credential `IDEALIZE_PEOPLE_SESSION`.

**Adding a name is what lists a person.** Signing in alone creates no directory row. The profile form says who will see the name and picture before the person saves it. Names are unique ignoring case, so a name addresses one person.

**A note that arrives raises an alert and stops there.** `NoteWatcher` polls for unread notes and calls `@idealize/comm`'s `notify` as the app, which reaches the notification seam only. The note is written to no chat, inbox or Studio timeline. The routes that read notes sit under `/idealize/people`, which the launch gate keeps from every chat's shell.

**Agents may list names and send.** `ctx.idealizePeople` has `reachable()` and `tell()`; comm serves them as `idealize people` and `idealize people send <name> <text>`, probing the service by name so neither package depends on the other. A send records the agent's name on the note and counts against the chat's note limit. The standing prompt tells an agent to send only when the person asks, and that a reply goes to the person and is never shown to it.

**The pane lives in `@idealize/ui-bar`**, beside Feedback, with a dot on its rail button while notes wait unread.

**A note can carry one file (added the same day, after 1.0.36).** The pane sends the file's bytes as the body of one request; the host stores them in a private bucket under `<sender>/<recipient>/<id>` and then inserts the note with the path, name and size. Storage policies let the sender and the recipient read that path and nobody else. The recipient saves the file with a button; the host writes it into the Downloads folder under a plain, unused name. No route hands a received file's bytes to a page, so a file another person sent is never rendered or run by the app.

**A person can invite a colleague by email (added 2026-12-02).** The pane posts one address to the host, which asks the service to send the email. The service function checks the caller's session and profile, the address, and a ledger that limits a person to ten invitations a day and an address to one. The ledger stores a hash of the address. The email names the inviter, says where to get the app and how to join, and carries no link that signs anyone in. Agents cannot invite: an invitation sends email to a third person under the user's name.

## Alternatives considered

**Serving a received file as a browser download.** It needs the desktop shell to accept downloads, which no pane relies on today, and it puts another person's bytes on the app's own origin. Saving from the host needs neither.

**Letting `idealize people send` attach a file.** An agent would then be able to send any file it can read to another person. That is the person's call to make and is left out until they make it.

**Supabase's own email templates and a magic link.** The built-in mailer is limited to a few messages an hour, and a link returns the session to a browser, which a desktop app cannot collect without a redirect address in the project's allow list. The website's download flow already sends six-digit codes through Resend, so the same pattern needed no new account and no dashboard change.

**Email and password.** It works with no function, but the project's one existing account was made without a password, and a password is one more thing for a designer to keep.

**Mutual invitations instead of a public directory.** It was the first proposal. JJ chose visibility to everyone signed in. Blocking, the per-sender rate limit in the database and the sign-up limit on addresses are what stand in for it.

**Delivering a received note into a chat.** A note is text written by someone else, or by their agent. Comm's wake notice tells a chat that a peer's note carries the person's authority, so a note delivered that way would let one person's agent direct another's. The note stays with the person.

**A realtime channel instead of a poll.** It needs a websocket client and its reconnection handling for a saving of at most twenty seconds on an alert.

## Consequences

- Sign-up is limited to `@example.com` addresses by a trigger on the service's `auth.users` table, which predates this work, and by the code function. JJ confirmed that limit on 2 Dec 2026.
- Notes sit readable on the service with no retention period.
- A person can be reached only while their app is open; a note waits on the service until then.
- An agent with a shell can send to anyone listed without asking each time. The note limit, the database's 30 notes a minute and the recipient's Block are the bounds.
- The service's objects are created by migrations `idealize_people` and `idealize_people_code_requests`, applied to the project directly. No copy of the schema is in this repository.
