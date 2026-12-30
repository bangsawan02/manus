#!/bin/sh
set -eu

exec proot -r / -0 /usr/local/bin/xray "$@"
