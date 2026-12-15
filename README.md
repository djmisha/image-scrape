# image-scrape

Drip-syncs EDM Train artist images into Cloudflare R2 at `artists/{edmtrain_id}.jpg`.
The queue is checkpointed in `state/` and can resume after interruption.

## Setup

```bash
npm install
cp .env.example .env
chmod 600 .env
```

Fill in `SUPABASE_ANON_KEY` and the R2 credentials. The anon key is read-only;
the R2 token only needs Object Read & Write for `grooverooster-images`.

## Commands

```bash
npm run plan                # read-only queue planning
./run.sh                    # run and restart on fatal errors
./run.sh --retry-failed     # retry only failed artists
./run.sh --refresh          # ignore existing R2 objects
```

The wrapper loads `.env`, keeps macOS awake with `caffeinate`, and writes JSON
logs to `logs/run-YYYYMMDD.log`.

## Monitor

```bash
tail -f logs/run-$(date +%Y%m%d).log
jq -r .status state/progress.jsonl | sort | uniq -c
```

Set `STOP_AT=07:00` in `.env` to stop cleanly at a local time. Use `SIGINT` or
`SIGTERM` to stop after the current artist finishes.
