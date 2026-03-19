# HEARTBEAT.md — Automated Health Checks

> Runs on heartbeat polls (default every 2h).
> Customize with your own monitoring checks.

## ⚡ FIX FIRST, ALERT SECOND (Global Rule)
When ANY heartbeat check flags an issue:
1. **Investigate the root cause** — query DB, check logs, read code
2. **Fix it if possible** — clear stale data, patch code, restart
3. **Alert human ONLY if** you can't fix it OR it needs their input
4. Log what you found + fixed in `memory/YYYY-MM-DD.md`

## Example Checks

### System Health
```bash
# Check if critical services are running
curl -s http://localhost:PORT/healthz
```

### Error Monitor
```bash
# Check for recent errors in your app
# Customize for your stack (Supabase, Vercel, AWS, etc.)
```

### Cron Health
```bash
# Check if scheduled jobs are running on time
# Alert if jobs are stuck or failing repeatedly
```

## Adding Your Own Checks

Each check should follow the 4-step pattern:

```
Detect:     What signal to look for
Remediate:  Safe auto-fix (with attempt limits)
Verify:     Confirm the fix worked
Escalate:   Alert human when threshold exceeded or fix failed
```

## Quiet Hours

Stay quiet late night (23:00-08:00 local time) unless urgent.

## When Nothing Needs Attention

Reply exactly: HEARTBEAT_OK
