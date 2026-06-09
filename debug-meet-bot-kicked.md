[OPEN] Debug Session: meet-bot-kicked

## Symptom
- Bot opens Google Meet link and gets thrown out immediately when trying to join.

## Expected
- Bot stays in meeting (or waits in lobby) and can read captions / transcript.

## Hypotheses (Falsifiable)
- H1: The bot is joining as a guest and the meeting blocks guests or requires admin approval, causing immediate removal.
- H2: The bot is not authenticated (or loses session), so it is redirected to a login/permission page and then exits meeting.
- H3: Captions / meeting UI is not reached because join buttons are different, so the bot clicks the wrong element and navigates away.
- H4: Meet detects automation / unsupported browser state and forces the bot out (redirect or error banner).
- H5: Network/permission issues (3rd party cookies, blocked resources) cause Meet to fail and return to home / rejoin screen.

## Evidence to Collect (via debug logs)
- URL + navigation timeline (before join, after join, after “kicked out”)
- Presence of key UI texts (Join now / Ask to join / You left the meeting / You can't join / Sign in)
- Network response errors (4xx/5xx) for meet/google resources
- Browser console/page errors

## Status
- Next: add instrumentation, reproduce once, review logs, then implement minimal fix.

