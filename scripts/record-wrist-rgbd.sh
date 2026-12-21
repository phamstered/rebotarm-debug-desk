#!/usr/bin/env bash
# Run on the ROS host. Only subscribe to observation topics, never replay into a live graph.
set -eo pipefail
umask 077
seconds=${1-6}
if [[ $# -gt 1 || ! $seconds =~ ^([1-9]|[12][0-9]|30)$ ]]; then
  echo "Expected duration in seconds (1-30)" >&2
  exit 2
fi
source /opt/ros/humble/setup.bash
dir=$(mktemp -d "$HOME/wrist-rgbd.XXXXXXXX")
echo "Recording in $dir"
wrist=/cameras/left_arm/wrist
topics=("$wrist/color/image_raw" "$wrist/aligned_depth_to_color/image_raw"
        "$wrist/color/camera_info" "$wrist/aligned_depth_to_color/camera_info"
        /tf /tf_static /joint_states)
status=0
timeout -s INT -k 10 "$seconds" ros2 bag record -o "$dir/scene" -s sqlite3 \
  --max-cache-size 67108864 "${topics[@]}" </dev/null || status=$?
# GNU timeout returns 124 after the requested SIGINT. Check the finalized bag in either case.
if [[ $status != 0 && $status != 124 ]]; then exit "$status"; fi
ros2 bag info "$dir/scene"
cd "$dir/scene"
python3 - "${topics[@]}" <<'PY'
import pathlib
import sqlite3
import sys

missing = set(sys.argv[1:])
for path in pathlib.Path.cwd().glob("*.db3"):
    with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
        rows = db.execute("SELECT name FROM topics WHERE EXISTS "
                          "(SELECT 1 FROM messages WHERE topic_id = topics.id)")
        missing.difference_update(row[0] for row in rows)
if missing:
    sys.exit("Missing or empty topics: " + ", ".join(sorted(missing)))
PY
sha256sum *.db3 metadata.yaml > SHA256SUMS
