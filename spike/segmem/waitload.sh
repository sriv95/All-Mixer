#!/bin/zsh
for i in $(seq 1 30); do l=$(uptime | sed 's/.*averages: //' | awk '{print $1}'); echo "load $l"; if (( l < 2.0 )); then exit 0; fi; sleep 10; done; exit 1
