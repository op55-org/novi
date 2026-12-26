#!/usr/bin/env bash
# Puts the database engines the tests start themselves in tmp/engines, for
# GitHub's Ubuntu runners (x86-64): ClickHouse, MariaDB, and InfluxDB 3.
# PostgreSQL comes with the runner. Without them their tests would skip, and
# a run would pass without having tried them. Each download is held to its
# published checksum; to take another version, change both.
set -euo pipefail
cd "$(dirname "$0")/.."

CLICKHOUSE=26.11.32.9
CLICKHOUSE_SHA512=226678df96cd52fac4bf71dc2b7542903f6f473097da7dab905f5b7547822ce8dd0c108c885bc207061614955653f66c1e98691112f017c506183791bfc8ff08
MARIADB=10.6.28
MARIADB_SHA256=80ca39575e5dd9670d9015b674835cd1d37548576547425763694d1bcc686ce2
INFLUXDB=3.12.3
INFLUXDB_SHA256=03ebd3a1a376c6cf97679a5551b344bcbe604262a1f75059f4692f675ae0f3ef

engines="$PWD/tmp/engines"
downloads="$(mktemp -d)"
trap 'rm -rf "$downloads"' EXIT
mkdir -p "$engines/mariadb" "$engines/influxdb3"

fetch() { curl --fail --silent --show-error --location --retry 5 --retry-all-errors --output "$downloads/$1" "$2"; }

clickhouse() {
  fetch clickhouse.tgz "https://github.com/ClickHouse/ClickHouse/releases/download/v$CLICKHOUSE-stable/clickhouse-common-static-$CLICKHOUSE-amd64.tgz"
  echo "$CLICKHOUSE_SHA512  $downloads/clickhouse.tgz" | sha512sum --check --quiet
  tar -xzf "$downloads/clickhouse.tgz" -C "$downloads" "clickhouse-common-static-$CLICKHOUSE/usr/bin/clickhouse"
  mv "$downloads/clickhouse-common-static-$CLICKHOUSE/usr/bin/clickhouse" "$engines/clickhouse"
}

mariadb() {
  fetch mariadb.tar.gz "https://archive.mariadb.org/mariadb-$MARIADB/bintar-linux-systemd-x86_64/mariadb-$MARIADB-linux-systemd-x86_64.tar.gz"
  echo "$MARIADB_SHA256  $downloads/mariadb.tar.gz" | sha256sum --check --quiet
  # Its own test suite, headers, and static libraries are most of it.
  tar -xzf "$downloads/mariadb.tar.gz" -C "$engines/mariadb" --strip-components 1 \
    --exclude='*/mysql-test' --exclude='*/mariadb-test' --exclude='*/sql-bench' --exclude='*/include' --exclude='*.a' --exclude='*/man'
}

influxdb() {
  fetch influxdb.tar.gz "https://dl.influxdata.com/influxdb/releases/influxdb3-core-${INFLUXDB}_linux_amd64.tar.gz"
  echo "$INFLUXDB_SHA256  $downloads/influxdb.tar.gz" | sha256sum --check --quiet
  tar -xzf "$downloads/influxdb.tar.gz" -C "$engines/influxdb3" --strip-components 1
}

clickhouse & one=$!
mariadb & two=$!
influxdb & three=$!
wait "$one"
wait "$two"
wait "$three"
du -sh "$engines"/*
