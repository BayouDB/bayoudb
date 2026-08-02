#!/usr/bin/env bash
set -euo pipefail

# Spotligh index reset (all mounted volumes)
# 1) Turn off Spotlight indexing
sudo mdutil -a -i off

# 2) Wipe and rebuild metadata index
sudo mdutil -a -E

# 3) Restart Spotlight indexing daemon
sudo launchctl kickstart -k system/com.apple.metadata.mds

# 4) Turn indexing back on
sudo mdutil -a -i on

# 5) Show current status
mdutil -a -s
