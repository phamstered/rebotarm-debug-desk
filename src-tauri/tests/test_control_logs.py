import importlib.util
from pathlib import Path
import os
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('control_logs', Path(__file__).parents[1] / 'src/control_logs.py')
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)


class LogTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.cache = self.home / '.cache/robot-console'
        self.cache.mkdir(parents=True)

    def read(self, source='teleop', download=False):
        return reader.read_log(source, download, self.home)

    def test_missing_and_append(self):
        self.assertFalse(self.read()['exists'])
        p = self.cache / 'arm-teleop.log'
        p.write_text('first\n')
        a = self.read()
        p.write_text('first\nsecond\n')
        b = self.read()
        self.assertEqual(b['content'], 'first\nsecond\n')
        self.assertNotEqual(a['revision'], b['revision'])
        p.write_text('rotated\n')
        self.assertEqual(self.read()['content'], 'rotated\n')

    def test_tail_bounds_and_full_download(self):
        content = ('previous line\n' * 15000) + 'last line\n'
        (self.cache / 'arm-teleop.log').write_text(content)
        tail = self.read()
        self.assertTrue(tail['truncated'])
        self.assertLessEqual(len(tail['content'].encode()), 128 * 1024)
        self.assertTrue(tail['content'].endswith('last line\n'))
        self.assertLessEqual(len(tail['content'].splitlines()), 2000)
        self.assertEqual(self.read(download=True)['content'], content)
        with (self.cache / 'arm-teleop.log').open('wb') as stream:
            stream.truncate(32 * 1024 * 1024 + 1)
        with self.assertRaisesRegex(ValueError, '32 MiB'):
            self.read(download=True)

    def test_many_short_lines_are_bounded_without_affecting_download(self):
        content = 'x\n' * 3000
        (self.cache / 'arm-teleop.log').write_text(content)
        self.assertEqual(len(self.read()['content'].splitlines()), 2000)
        self.assertTrue(self.read()['truncated'])
        self.assertEqual(self.read(download=True)['content'], content)

    def test_latest_controller_log_and_rotation(self):
        root = self.home / '.ros/log'
        root.mkdir(parents=True)
        self.assertFalse(self.read('controller')['exists'])
        old = root / 'ros2_control_node_1.log'
        new = root / 'ros2_control_node_2.log'
        old.write_text('old'); new.write_text('new')
        os.utime(old, ns=(1, 1)); os.utime(new, ns=(2, 2))
        self.assertEqual(self.read('controller')['content'], 'new')
        os.utime(old, ns=(3, 3))
        self.assertEqual(self.read('controller')['content'], 'old')

    def test_sources_paths_and_non_regular_files(self):
        for source in ['unknown', '../secret', 'teleop;id']:
            with self.assertRaises(ValueError): self.read(source)
        outside = self.home / 'secret'
        outside.write_text('secret')
        path = self.cache / 'arm-teleop.log'
        path.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, '越过'): self.read()
        path.unlink(); os.mkfifo(path)
        with self.assertRaisesRegex(ValueError, '普通文件'): self.read()
        path.unlink(); path.write_bytes(b'line\xff\n')
        self.assertIn('\ufffd', self.read()['content'])
        for source, stem in [('trajectory', 'trajectory'), ('gemini', 'realsense'), ('realsense', 'd435i')]:
            (self.cache / ('arm-' + stem + '.log')).write_text(source)
            self.assertEqual(self.read(source)['content'], source)

    def test_app_session_clears_all_sources_without_truncating_remote_logs(self):
        for source in ('teleop', 'trajectory', 'realsense', 'd435i'):
            (self.cache / f'arm-{source}.log').write_text('historical\n')
        root = self.home / '.ros/log'; root.mkdir(parents=True)
        controller = root / 'ros2_control_node_1.log'; controller.write_text('old controller\n')
        baseline = reader.capture_baseline(self.home)
        for source in ('teleop', 'trajectory', 'realsense', 'gemini', 'controller'):
            self.assertEqual(reader.read_log(source, home=self.home, baseline=baseline)['content'], '')
        path = self.cache / 'arm-trajectory.log'
        with path.open('a') as stream: stream.write('new output\n')
        for download in (False, True):
            result = reader.read_log('trajectory', download, self.home, baseline)
            self.assertEqual(result['content'], 'new output\n')
            self.assertFalse(result['truncated'])
        self.assertEqual(path.read_text(), 'historical\nnew output\n')
        self.assertEqual(reader.read_log('vla', home=self.home, baseline=baseline)['content'], 'new output\n')
        restarted = reader.capture_baseline(self.home)
        self.assertEqual(reader.read_log('trajectory', home=self.home, baseline=restarted)['content'], '')

    def test_terminal_separates_external_and_wrist_camera_logs(self):
        (self.cache / 'arm-realsense.log').write_text('wrist\n')
        (self.cache / 'arm-d435i.log').write_text('external\n')
        self.assertEqual(reader.terminal_batch({}, self.home)['entries'], [
            dict(source='realsense', message='external'), dict(source='gemini', message='wrist')])

    def test_new_files_replacement_and_in_place_truncation_show_new_output(self):
        path = self.cache / 'arm-trajectory.log'; path.write_text('previous\n')
        baseline = reader.capture_baseline(self.home)
        path.write_text('new run with longer output\n')
        self.assertEqual(reader.read_log('trajectory', home=self.home, baseline=baseline)['content'], path.read_text())
        path.unlink(); path.write_text('replacement\n')
        self.assertEqual(reader.read_log('trajectory', home=self.home, baseline=baseline)['content'], 'replacement\n')
        root = self.home / '.ros/log'; root.mkdir(parents=True)
        new = root / 'ros2_control_node_123.log'; new.write_text('fresh controller\n')
        self.assertEqual(reader.read_log('controller', home=self.home, baseline=baseline)['content'], 'fresh controller\n')

    def test_archived_restart_with_identical_bytes_is_not_hidden_by_old_cursor(self):
        path = self.cache / 'arm-trajectory.log'
        path.write_text('identical startup footer\n')
        baseline = reader.capture_baseline(self.home)
        path.rename(self.cache / 'previous.log')
        path.write_text('identical startup footer\n')
        result = reader.read_log('trajectory', home=self.home, baseline=baseline)
        self.assertEqual(result['content'], 'identical startup footer\n')

    def test_session_baseline_rejects_symlink_escape_and_fifo(self):
        outside = self.home / 'secret'; outside.write_text('secret')
        path = self.cache / 'arm-teleop.log'; path.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, '越过'): reader.capture_baseline(self.home)
        path.unlink(); os.mkfifo(path)
        with self.assertRaisesRegex(ValueError, '普通文件'): reader.capture_baseline(self.home)

    def test_terminal_byte_cursor_retains_split_utf8_without_replaying_complete_lines(self):
        path = self.cache / 'arm-teleop.log'
        path.write_bytes(b'complete\n' + '中'.encode()[:1])
        first = reader.terminal_batch({}, self.home)
        self.assertEqual([e['message'] for e in first['entries']], ['complete'])
        self.assertEqual(first['cursors'][str(path)]['size'], len(b'complete\n'))
        with path.open('ab') as stream: stream.write('中'.encode()[1:] + b'\n')
        second = reader.terminal_batch(first['cursors'], self.home)
        self.assertEqual([e['message'] for e in second['entries']], ['中'])
        self.assertEqual(reader.terminal_batch(second['cursors'], self.home)['entries'], [])

    def test_terminal_rotation_and_high_volume_are_explicit_and_bounded(self):
        path = self.cache / 'arm-trajectory.log'
        path.write_text('x\n' * 2100)
        first = reader.terminal_batch({}, self.home)
        self.assertEqual(len(first['entries']), 2001)
        self.assertIn('截断', first['entries'][0]['message'])
        self.assertEqual(reader.terminal_batch(first['cursors'], self.home)['entries'], [])
        path.rename(self.cache / 'old.log'); path.write_text('new run\n')
        second = reader.terminal_batch(first['cursors'], self.home)
        self.assertEqual([e['message'] for e in second['entries']], ['new run'])
        self.assertEqual([e['source'] for e in second['entries']], ['trajectory'])

    def test_terminal_long_unterminated_and_invalid_utf8_output_does_not_stall(self):
        path = self.cache / 'arm-teleop.log'
        path.write_bytes(b'x' * (130 * 1024))
        first = reader.terminal_batch({}, self.home)
        self.assertIn('截断', first['entries'][0]['message'])
        self.assertEqual(reader.terminal_batch(first['cursors'], self.home)['entries'], [])
        with path.open('ab') as stream: stream.write(b'bad \xff\n')
        second = reader.terminal_batch(first['cursors'], self.home)
        self.assertEqual([e['message'] for e in second['entries']], ['bad \ufffd'])


if __name__ == '__main__': unittest.main()
