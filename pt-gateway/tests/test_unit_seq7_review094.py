#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""unit：复核 0.9.4 四项——Base64 异常内容校验 / 原子落盘 / no_download 不建目录。

全程 mock 传输层，使用虚拟 key，不联网、不花钱。只验证本地解码、落盘与状态输出。
"""
import base64
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import pt_video  # noqa: E402

_KEY = "sk-test-seq7-review094"
# 1x1 合法 PNG
_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="


def _args(tmp, **kw):
    d = dict(prompt="offline", duration=5, resolution="720p", ratio="adaptive",
             aspect_ratio="1:1", n=1, response_format="base64", seed=None,
             first_frame=None, last_frame=None, ref_image=[], ref_video=[], ref_audio=[],
             size=None, strict_params=False, no_audio=True, no_prompt_extend=False,
             watermark=False, output=(str(Path(tmp) / "result.png") if tmp else None),
             no_download=False, timeout=1, json=True)
    d.update(kw)
    return SimpleNamespace(**d)


def _run(entries, tmp, **kw):
    """走完整 _run_one，返回 (exit, json结果)。"""
    out, err = io.StringIO(), io.StringIO()

    def dl(url, path, key):
        Path(path).write_bytes(base64.b64decode(_PNG_B64))
        return True

    with mock.patch.object(pt_video, "_api_call",
                           return_value={"data": entries, "_request_id": "dummy"}), \
         mock.patch.object(pt_video, "download_binary", side_effect=dl), \
         redirect_stdout(out), redirect_stderr(err):
        code = pt_video._run_one(_KEY, "image-01", "image", _args(tmp, **kw))
    return code, json.loads(out.getvalue())


class TestBase64Integrity(unittest.TestCase):
    """复核 0.9.4 #1：坏内容不得当图片报成功。"""

    def test_valid_base64_ok(self):
        with tempfile.TemporaryDirectory() as d:
            code, r = _run([{"b64_json": _PNG_B64}], d)
            self.assertEqual(0, code)
            self.assertTrue(r["ok"])
            self.assertEqual("ok", r["status"])
            self.assertEqual(1, len(r["outputs"]))
            self.assertEqual(b"\x89PNG", Path(r["outputs"][0]).read_bytes()[:4])

    def test_invalid_base64_empty_file_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            code, r = _run([{"b64_json": "!!!!"}], d)
            self.assertEqual(3, code)
            self.assertFalse(r["ok"])
            self.assertEqual("partial", r["status"])
            self.assertEqual([], r["outputs"])
            self.assertEqual(1, len(r["download_failed_urls"]))

    def test_json_error_body_rejected(self):
        bad = base64.b64encode(b'{"error":"generation failed"}').decode()
        with tempfile.TemporaryDirectory() as d:
            code, r = _run([{"b64_json": bad}], d)
            self.assertEqual(3, code)
            self.assertFalse(r["ok"])
            self.assertEqual([], r["outputs"])

    def test_html_error_body_rejected(self):
        bad = base64.b64encode(b"<!doctype html><html>error</html>").decode()
        with tempfile.TemporaryDirectory() as d:
            code, r = _run([{"b64_json": bad}], d)
            self.assertEqual(3, code)
            self.assertEqual([], r["outputs"])

    def test_mixed_valid_invalid_partial_no_residue(self):
        with tempfile.TemporaryDirectory() as d:
            code, r = _run([{"b64_json": _PNG_B64}, {"b64_json": "!!!!"}], d, n=2)
            self.assertEqual(3, code)
            self.assertEqual("partial", r["status"])
            self.assertEqual(1, len(r["outputs"]))
            self.assertEqual(1, len(r["download_failed_urls"]))
            # 原子落盘：坏的那张不留 0 字节目标文件，也不留 .part 临时文件
            files = list(Path(d).iterdir())
            self.assertEqual(1, len([f for f in files if f.name.endswith(".png")]))
            self.assertFalse(any(f.name.endswith(".part") for f in files))

    def test_multiple_valid_all_ok(self):
        with tempfile.TemporaryDirectory() as d:
            code, r = _run([{"b64_json": _PNG_B64}, {"b64_json": _PNG_B64}], d, n=2)
            self.assertEqual(0, code)
            self.assertEqual(2, len(r["outputs"]))


class TestNoDownloadNoMkdir(unittest.TestCase):
    """复核 0.9.4 #4：纯 URL + no_download 不依赖目录写入。"""

    def test_url_no_download_survives_mkdir_denied(self):
        with mock.patch.object(pt_video, "_api_call",
                               return_value={"data": [{"url": "https://result.invalid/a.png"}]}), \
             mock.patch.object(Path, "mkdir", side_effect=PermissionError("dir write denied")):
            urls, outputs, failed = pt_video.generate_image(
                _KEY, "image-01", _args(None, no_download=True, response_format="url"), 30)
        self.assertEqual(["https://result.invalid/a.png"], urls)
        self.assertEqual([], outputs)
        self.assertEqual([], failed)


if __name__ == "__main__":
    unittest.main(verbosity=2)
