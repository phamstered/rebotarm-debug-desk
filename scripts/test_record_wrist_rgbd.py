"""Exercise the SSH stdin recorder with synthetic rosbag2 tables, without ROS."""
import pathlib
import sqlite3
import subprocess
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).with_name("record-wrist-rgbd.sh").read_text()
TOPICS = [
    "/cameras/left_arm/wrist/color/image_raw",
    "/cameras/left_arm/wrist/aligned_depth_to_color/image_raw",
    "/cameras/left_arm/wrist/color/camera_info",
    "/cameras/left_arm/wrist/aligned_depth_to_color/camera_info",
    "/tf", "/tf_static", "/joint_states",
]
STUBS = """
source() { :; }
timeout() {
    [[ "$*" == "-s INT -k 10 8 ros2 bag record -o "* ]] || return 1
    shift 9
    cp -R "$HOME/fixture" "$1" || return 1
    shift 5
    printf '%s\\n' "$@" > "$HOME/recorded"
    return 124
}
ros2() { [[ "$1 $2" == 'bag info' ]]; }
sha256sum() { echo "$@"; }
"""


class WristRecorderTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = pathlib.Path(tmp.name)
        fixture = self.home / "fixture"
        fixture.mkdir()
        (fixture / "metadata.yaml").touch()
        self.db = sqlite3.connect(fixture / "scene_0.db3")
        self.addCleanup(self.db.close)
        with self.db:
            self.db.executescript("CREATE TABLE topics(id, name); CREATE TABLE messages(topic_id);")
            self.db.executemany("INSERT INTO topics VALUES (?, ?)", enumerate(TOPICS))
            self.db.execute("INSERT INTO messages SELECT id FROM topics")

    def record(self, seconds="8"):
        return subprocess.run(["bash", "-s", "--", seconds], cwd=self.home,
                              input='HOME="$PWD"\n' + STUBS + SCRIPT,
                              capture_output=True, text=True, timeout=10)

    def test_complete(self):
        result = self.record()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.home / "recorded").read_text().splitlines(), TOPICS)
        self.assertEqual(len(list(self.home.glob("wrist-rgbd.*/scene/SHA256SUMS"))), 1)

    def test_missing_and_empty(self):
        with self.db:
            self.db.execute("DELETE FROM topics WHERE name = '/tf_static'")
            self.db.execute("DELETE FROM messages WHERE topic_id = 1")
        result = self.record()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("/tf_static", result.stderr)
        self.assertIn(TOPICS[1], result.stderr)
        self.assertFalse(list(self.home.glob("wrist-rgbd.*/scene/SHA256SUMS")))

    def test_invalid_duration(self):
        for seconds in ("0", "31", "-1", "2.5", ""):
            self.assertEqual(self.record(seconds).returncode, 2)
        self.assertFalse((self.home / "recorded").exists())


if __name__ == "__main__":
    unittest.main()
