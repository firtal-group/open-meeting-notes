---
description: Turn a recorded meeting transcript into structured notes (notes.md)
argument-hint: "[folder name or slug, defaults to the most recent transcript]"
---

Generate structured meeting notes from a recording captured by the Meeting Notes
Recorder extension. Works from any directory (this is a user-level command).

Transcripts live in: `{{TRANSCRIPTS_DIR}}`

(The installer replaces `{{TRANSCRIPTS_DIR}}` with the real path. If you are
reading this in the repo, it points at `transcripts/` next to the server.)

## Which meeting

Argument: `$ARGUMENTS`

- If an argument is given, find the matching folder under the transcripts dir
  (exact name, or the most recent folder whose name contains the argument).
- If no argument is given, use the **most recently modified** folder there.

Confirm which folder you picked in one line before writing.

## Inputs to read

From the chosen `transcripts/<folder>/`:
- `transcript.txt` the transcription (plain text followed by timestamped lines).
- `meta.json` with `title`, `date`, `attendees`, `duration_sec`, `lang`, `url`.

If `transcript.txt` is missing or empty, stop and say so. The server may have
failed: check `{{LOG_PATH}}` and, if you installed the always-on service, that it
is running (`launchctl list | grep open-meeting-notes`).

## Resolve attendees from your calendar (optional, do this before writing)

The transcript does NOT contain reliable names. Whisper mishears proper nouns
(e.g. "Catherine" becomes "Katrin", "Joaquin" becomes "Walking"). If you have a calendar MCP
connected, get the real attendees from the calendar instead of the spoken text:

1. From `meta.json`, take `url` (the Meet/Teams link) and `date`.
2. List events for that day in your timezone (set `timeMin`/`timeMax` to span the
   meeting date) and find the event whose meeting link contains the meeting code
   from `url`. Match on the code, not the full URL.
3. Use that event's attendees as the authoritative **Attendees**: prefer display
   names, fall back to the email local-part. Treat this list as the source of
   truth for names. When the transcript clearly refers to a person by a mis-heard
   name, write the correct name from the attendee list instead. Use the event's
   title to sanity-check the meeting name.
4. If no calendar event matches (ad-hoc meeting) or no calendar is reachable, fall
   back to `meta.attendees`; if that's also empty, write "not recorded". State in
   your closing summary which source you used (calendar / meta / none).

If you have no calendar MCP, skip this section and use `meta.attendees`.

## Output

Write `notes.md` into the **same folder**. Do not overwrite the transcript files.

The transcription is auto-generated (MLX-Whisper) so expect some noise: garbled
names, wrong homophones, run-on segments. Read for intent, not literally. Don't
invent anything that isn't supported by the transcript.

**Follow the notes prompt** for language, style, and structure. Read it from
`{{NOTES_PROMPT_FILE}}`; if that file does not exist, read `notes-prompt.default.md`
in the same `server/` folder. Produce the notes exactly as that prompt instructs,
filling the Attendees line with the calendar-resolved attendees if you found them.
(The prompt is user-editable from the extension's Settings, so always re-read it
rather than assuming a fixed structure.)

After writing, print a short summary: the folder, how many action items, and any
spots where the transcript was too garbled to interpret confidently. If there are
clear action items, offer (do not auto-run) to add them to your task manager.
