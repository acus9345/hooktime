#!/bin/sh
# Stand-in for a guard that shells out to something slow (a linter, a network check...).
cat > /dev/null
sleep 0.15
exit 0
