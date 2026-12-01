# FixtureIQ alerts

Sends FixtureIQ push notifications (kick-off, goals, red cards, half-time, second
half, full-time) for Premier League matches, even when the app is closed.

FPL has no half-time flag, so half-time is when the minutes played have sat at 45
for 5 minutes (at least 47 minutes after kick-off). That's usually 2 to 4 minutes
after the whistle. Second half is when the minutes start moving again.

- Runs on GitHub Actions (`.github/workflows/alerts.yml`).
- GitHub's "every 5 minutes" schedule is best effort and in practice starts a run
  only every few hours. So once a run starts and there's a match live or kicking
  off within 6 hours, it keeps watching: every minute during play, every 5 minutes
  while waiting for kick-off. Near GitHub's 6-hour limit it starts the next run
  itself. With no football on, it checks once and stops.
- If the last check was more than 20 minutes ago, goals and cards from that gap
  are skipped (old news); full-time alerts still go out.
- Reads live scores from the official Fantasy Premier League data.
- Sends to phones that favourited the match or have a prediction on it, using the
  Expo push service.
- Needs one repository secret: `FIREBASE_SERVICE_ACCOUNT` (Firebase admin key JSON).

To be sure a match day is covered, start the workflow by hand from the Actions tab
("Run workflow") any time in the 6 hours before the first kick-off. It then runs
through to the final whistle.

GitHub pauses scheduled jobs after 60 days without any change to the repository.
If alerts stop, open the Actions tab and re-enable the "Match alerts" workflow.

Test locally without sending anything: `DRY_RUN=1 node send-alerts.js`
(add `WATCH_MINUTES=10` to try the watch loop)
