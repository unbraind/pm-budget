#!/bin/sh
# Usage: launch-gate.sh ITEM METER ESTIMATE
if [ "$#" -ne 3 ]; then
  printf '%s\n' 'Usage: launch-gate.sh ITEM METER ESTIMATE' >&2
  exit 2
fi

exec pm budget gate "$1" --meter "$2" --estimate "$3" --json
