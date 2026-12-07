# @idealize/people

The People tab's host half. A person signs in with a code sent to their email, adds a name and a picture, and is then listed to everyone else signed in. They and their agents can send notes to anyone listed. The `idealize-people` row of the `idealize` profile bundle mounts it.

A note that arrives raises one alert and waits in the People tab. It enters no chat, no inbox and no Studio timeline, and the launch gate admits no chat's shell to the routes that read it, so no agent sees or acts on it (JJ, 2 Dec 2026).

## The service

A Supabase project the composition names with `origin` and `publishableKey`. Row-level security there is the authority; this package adds no access rule of its own.

| Object | Rule |
|---|---|
| `idealize_people` (id, name, avatar_version) | Every signed-in person reads every row. A person writes their own row only. Names are unique, ignoring case. |
| `idealize_people_notes` (sender, recipient, body, via_agent, read_at) | Sender and recipient read a note. A person sends as themselves. The recipient alone sets `read_at`. A trigger refuses a note the recipient blocked, and more than 30 notes a minute from one sender. |
| `idealize_people_notes` file columns (file_path, file_name, file_size) | Set together or not at all. `file_path` must begin `<sender>/<recipient>/`, the name is 200 characters at most, the size 20 MB at most. |
| `idealize_people_blocks` (blocker, blocked) | A person reads and writes their own blocks. |
| Storage bucket `idealize-people` | Public read. A person writes `<their id>.jpg` only: JPEG, 256 KB at most. |
| Storage bucket `idealize-people-files` | Private. A person writes and deletes under `<their id>/`; the sender and the recipient named in the path read. 20 MB at most. |
| Table `idealize_people_invites` (inviter, email_hash, created_at) | The invitation ledger. It holds a hash of each invited address, never the address, and only the `people-invite` function reads or writes it. |
| Function `people-invite` | Emails an invitation on behalf of a signed-in person who has a profile. It refuses an address outside the sign-up domain, the caller's own address, an address that has joined, an address invited in the last 24 hours, and an eleventh invitation from one person in 24 hours. |
| Function `people-request-code` | Emails Supabase Auth's own one-time code through Resend. Its source is `supabase/functions/people-request-code` in the website repository. |

The app exchanges the emailed code at `/auth/v1/verify` and keeps the session's refresh token as the credential `IDEALIZE_PEOPLE_SESSION`. `SessionKeeper` renews the access token one call at a time, because a refresh token works once. A refresh token the service refuses signs the person out; an unreachable service does not.

## Routes (loopback; mutations need `x-idealize-auth: 1`)

- `GET /idealize/people` → `{ configured, signedIn, email, me?, people }`. Each entry of `people` carries `unread` and `blocked`.
- `GET /idealize/people/status` → `{ configured, signedIn, unread }`, read from memory for the rail's unread dot.
- `POST /idealize/people/code` `{ email }`, then `POST /idealize/people/verify` `{ email, code }` → signed in.
- `POST /idealize/people/signout`.
- `POST /idealize/people/profile` `{ name?, avatar? }`: `avatar` is base64 JPEG. The first name creates the profile, which is what lists the person.
- `GET /idealize/people/avatar?id=&v=` → the picture; `v` is the picture's version, so the answer is cached for good.
- `GET /idealize/people/thread?with=` → `{ notes }`, oldest first.
- `POST /idealize/people/invite` `{ email }` → `{ email }`: asks the service to email an invitation from the person. The route is for the pane only; the `idealizePeople` service gives agents no way to invite.
- **Tags.** `tags.ts` reads `@TJ`, `TJ Smith` or `TJSmith` as the person named TJ Smith: the whole name first, then the name run together, then a first name one person has. A shared first name is refused with the candidates. The overview gives each person the `tag` the pane shows.
- `POST /idealize/people/send-file?to=&name=&body=`: the request body is the file's bytes. The file is stored first, then the note that carries it; a refused note removes the stored file. With no text, the file's name is the note's text.
- `POST /idealize/people/save` `{ note }` → `{ name }`: saves the note's file into the person's Downloads folder (`downloads.ts`). The sender's name is reduced to a plain file name and a taken name is numbered, so nothing is replaced. No route serves a received file's bytes to a page.
- `POST /idealize/people/send` `{ to, body }`, `POST /idealize/people/read` `{ from }`, `POST /idealize/people/block` `{ id, blocked }`.

A refusal answers with the service's status and `{ error }` in words fit to show; an unreachable service answers 502.

## What agents reach

`ctx.idealizePeople` has two methods, and `@idealize/comm` serves them as `idealize people` and `idealize people send <name> <text>`:

- `reachable()` → the names of everyone else in the directory.
- `tell(name, body, agent)` → sends a note to the person with exactly that name, recorded with `via_agent` so the recipient sees which agent sent it.

Neither reads a note. A name is text another person chose, so `idealize people` prints each one as a quoted string.

## The alert

`NoteWatcher` reads the unread notes every `pollSeconds` and raises one alert per arrival through `@idealize/comm`'s `notify` (the app's own caller, so it goes to the notification seam and nowhere an agent reads). Several arrivals in one check raise one alert. The same check feeds the unread count the rail reads.

## Configuration (`idealize-people` row)

| Field | Default | Meaning |
|---|---|---|
| `origin` | none | The Supabase project origin; `IDEALIZE_PEOPLE_ORIGIN` when empty. |
| `publishableKey` | none | The project's publishable key; `IDEALIZE_PEOPLE_KEY` when empty. |
| `pollSeconds` | 20 | Seconds between checks for new notes. |
| `requestTimeoutMs` | 15000 | Longest wait for one call to the service. |
| `renewMarginSeconds` | 60 | Renew the session this long before its access token lapses. |
| `threadLimit` | 200 | Notes shown when a thread opens. |
| `unreadLimit` | 200 | Unread notes read per check. |

## Model Experience

Indirectly, through the output of `idealize people`, a tool result `@idealize/comm` owns, which lists the names in the directory, while a note someone sent the person reaches no model.

#### KV Cache effect

Independent: nothing here enters a model request, so no prefix changes and no reuse is invalidated.

## Known Limitations and Deferred Work

- **Sign-up is limited to `@example.com` addresses.** A trigger on the service's `auth.users` table and the code function both enforce it. JJ confirmed the limit on 2 Dec 2026; opening People to other addresses means changing both.
- **Notes are stored readable on the service.** There is no end-to-end encryption and no retention period yet.
- **Files are sent by the person only.** `idealize people send` carries text; whether an agent may send a file off the machine is JJ's decision and is not built.
- **A received file is not scanned or quarantined.** It is saved with ordinary permissions and never opened by the app.
- **A file is held in memory while it travels**, once in the pane's request and once in the host, which the 20 MB limit bounds.
- **The refresh token sits in the credential file**, which a Terminal or Full access chat can read until keys move to the Keychain.
- **Notes arrive on a poll**, so an alert can trail the note by `pollSeconds`, and only while the app is open.
- **Chats without a shell cannot send.** There is no `idealize_people` tool beside the `idealize` command yet.
