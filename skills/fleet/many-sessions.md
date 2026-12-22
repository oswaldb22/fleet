# Many sessions

Fan out by giving each run a session named with a shared prefix and a number, `PREFIX-01`,
`PREFIX-02` …, so `fleet sessions HOST --json` shows the whole run. Each run writes its results
under `out/PREFIX-NN/` in the remote home and runs as its session's **job** (`fleet run`, as in
the Fleet skill). Start a few, check the host's load with
`fleet exec HOST -- uptime`, then widen; if the host is too small, ask the user before
`fleet create`, which costs money.

1. **Start all.** Each `run` creates its session and returns at once. Done when every `run`
   exits 0.
   ```sh
   H=HOST P=PREFIX N=$(seq -f %02g 1 4)
   for n in $N; do
     fleet run "$H" --session "$P-$n" --json -- sh -c "mkdir -p out/$P-$n && COMMAND > out/$P-$n/log 2>&1" >/dev/null
   done
   ```
2. **Wait, collect, close.** `fleet wait` blocks until a run ends and exits with its status, so
   waiting on each in turn waits for them all. Done when every `wait` has returned, `sync` exits 0
   and every session of the prefix is closed.
   ```sh
   for n in $N; do
     echo "$P-$n: $(fleet wait "$H" --session "$P-$n" --json | jq -r '.data.exitCode // .error.code')"
   done
   fleet sync "$H:out/" ./out/
   for n in $N; do fleet close "$H" --session "$P-$n" --yes --json; done
   ```
   Report every run whose line does not end in `0`. A `wait` cut off by a dropped connection loses
   nothing: run it again.
