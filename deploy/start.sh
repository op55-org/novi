#!/bin/sh
# Starts Novi with settings that suit the memory it has: Node takes them
# only from outside, before it runs. What the operator set (NODE_OPTIONS,
# MALLOC_...) wins. Node takes this process over, so it is the one the
# container's signals reach.

# In MB: what the machine has, or the container's limit where that is less
# (control groups, version 2 and 1).
# Not known, it is taken for a large machine's.
kb=
[ -r /proc/meminfo ] && read -r _ kb _ </proc/meminfo
memory=$((${kb:-1073741824} / 1024))
for file in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
  if [ -r "$file" ] && read -r limit <"$file" && [ "$limit" != max ] && [ $((limit / 1048576)) -lt "$memory" ]; then
    memory=$((limit / 1048576))
  fi
done

# In bytes: a piece of memory at least this large is mapped apart, and goes back
# to the system as it is freed. A smaller one goes back only once everything
# above it is free too: compiling and running the embedded database leaves some
# 70 MB so for good at 128 KB, and not at 32. With PostgreSQL there is no such
# rest, and mapping so much apart would only take time.
apart=131072
case "$NOVI_DATABASE_URL" in
  *[![:space:]]*) ;;
  *) if [ "$memory" -ge 320 ]; then apart=32768; fi ;;
esac

# Give the system back what is freed: without these, its allocator keeps an
# arena for each thread, and ever larger pieces.
export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX-2}"
export MALLOC_TRIM_THRESHOLD_="${MALLOC_TRIM_THRESHOLD_-131072}"
export MALLOC_MMAP_THRESHOLD_="${MALLOC_MMAP_THRESHOLD_-$apart}"

if [ "$memory" -le 384 ]; then
  # Node keeps up to 48 MB for new objects. With 6, it collects them more
  # often. Of an option given twice, Node takes the last.
  export NODE_OPTIONS="--max-semi-space-size=2${NODE_OPTIONS:+ $NODE_OPTIONS}"
  # The embedded database's code is compiled again as it is used, each piece
  # by a task that takes memory: one at a time, and not one a processor. Under
  # 320 MB there is no room for that, and it stays as it was first compiled.
  if [ "$memory" -lt 320 ]; then
    set -- --no-wasm-tier-up --no-wasm-dynamic-tiering server/main.js "$@"
  else
    set -- --wasm-num-compilation-tasks=1 server/main.js "$@"
  fi
  exec node "$@"
fi
exec node server/main.js "$@"
