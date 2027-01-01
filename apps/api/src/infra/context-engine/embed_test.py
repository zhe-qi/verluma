"""显式指定本机模型目录后运行。只对合成输入做单线程、离线数值和协议回归。"""

import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

SCRIPT = Path(__file__).with_name("embed.py").resolve()
MODULE = runpy.run_path(str(SCRIPT))
MODEL = "Xenova/bge-small-zh-v1.5"
VERSION = "v1-999a17ff4e1105e394725c1acaa562b1c5add78ed6c01d6b10e401a0efdd227d"
PREFIX = "为这个句子生成表示以用于检索相关文章："
MODELS = Path(sys.argv[1]).resolve() if __name__ == "__main__" and len(sys.argv) == 2 else None
for key in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
            "VECLIB_MAXIMUM_THREADS", "RAYON_NUM_THREADS"):
    os.environ[key] = "1"
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"


def request(purpose, texts):
    return {
        "version": 1, "modelVersion": VERSION, "requestId": str(uuid4()),
        "purpose": purpose, "texts": texts,
    }


def line(data):
    return json.dumps(data, ensure_ascii=False).encode() + b"\n"


class Protocol(unittest.TestCase):
    def test_frame_limit(self):
        text = "a" + "\x01" * (1_048_576 - 1)
        frame = line(request("document", [text]))
        self.assertGreater(len(frame), 6 * 1_048_576)
        answer = MODULE["respond"](frame, VERSION, lambda purpose, texts: [len(texts[0])])
        self.assertEqual(answer["rows"], [1_048_576])
        with self.assertRaises(ValueError):
            MODULE["respond"](b" " * MODULE["MAX_FRAME"] + b"\n", VERSION, self.fail)

    def test_reject_before_inference(self):
        good = request("document", ["内部材料"])
        for change in (
            {"version": True}, {"version": 2}, {"modelVersion": "旧模型"},
            {"purpose": "rerank"}, {"requestId": "无法对齐"}, {"extra": "意外字段"},
            {"texts": []}, {"texts": ["\0"]}, {"texts": [" "]}, {"texts": [1]},
            {"texts": ["甲"] * 65}, {"texts": ["a" * 1_048_576, "b"]},
        ):
            with self.assertRaises(ValueError):
                MODULE["respond"](line(good | change), VERSION, self.fail)
        for data in (line(good).rstrip(), b"\xff\n", b"{}\n", b"null\n", b"[]\n"):
            with self.assertRaises(ValueError):
                MODULE["respond"](data, VERSION, self.fail)

    def test_process_guards(self):
        checks = """
import os, runpy, sys
runpy.run_path(sys.argv[1])["isolate"]()
for key in ("ORT_DISABLE_TELEMETRY", "HF_HUB_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
    if os.environ[key] != "1":
        raise AssertionError(key)
for event, args in (("socket.connect", ()), ("subprocess.Popen", ()), ("open", ("x", "w", os.O_WRONLY))):
    try:
        sys.audit(event, *args)
    except PermissionError:
        continue
    raise AssertionError(event)
"""
        result = subprocess.run([sys.executable, "-I", "-B", "-c", checks, str(SCRIPT)],
                                env={}, capture_output=True, timeout=10, check=False)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))


@unittest.skipUnless(MODELS, "需显式指定本地权重目录")
class LocalModel(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer

        cls.np = np
        ort.disable_telemetry_events()
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        cls.session = ort.InferenceSession(
            str(MODELS / "bge-small-zh-v1.5-model_quantized.onnx"), options,
            providers=["CPUExecutionProvider"],
        )
        cls.tokenizer = Tokenizer.from_file(str(MODELS / "bge-small-zh-v1.5-tokenizer.json"))
        cls.tokenizer.enable_truncation(max_length=512)

    def run_worker(self, *frames, success=True):
        result = subprocess.run(
            [sys.executable, "-I", "-B", str(SCRIPT), str(MODELS), "1"],
            env={}, input=b"".join(line(data) for data in frames),
            capture_output=True, timeout=30, check=False,
        )
        self.assertEqual(len(result.stderr), 0)
        if not success:
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(len(result.stdout), 0)
            return
        self.assertEqual(result.returncode, 0)
        responses = [json.loads(row) for row in result.stdout.splitlines()]
        self.assertEqual(len(responses), len(frames))
        for frame, response in zip(frames, responses, strict=True):
            self.assertEqual({k: v for k, v in response.items() if k != "rows"}, {
                "version": 1, "modelVersion": VERSION, "model": MODEL, "requestId": frame["requestId"],
            })
            self.assertEqual(len(response["rows"]), len(frame["texts"]))
        return [response["rows"] for response in responses]

    def reference(self, texts):
        # 旧版逐条调用本方法。动态补齐只供对照，单条基线始终不补齐。
        if len(texts) > 1:
            self.tokenizer.enable_padding()
        else:
            self.tokenizer.no_padding()
        items = self.tokenizer.encode_batch(texts)
        args = {
            "input_ids": self.np.asarray([item.ids for item in items], dtype=self.np.int64),
            "attention_mask": self.np.asarray([item.attention_mask for item in items], dtype=self.np.int64),
            "token_type_ids": self.np.asarray([item.type_ids for item in items], dtype=self.np.int64),
        }
        matrix = self.session.run(None, args)[0][:, 0]
        return [cls / self.np.linalg.norm(cls) for cls in matrix]

    def test_batch_isolation(self):
        sample = "报销流程"
        equal = [sample, "人员管理"]
        mixed = [sample, "申请必须由管理部门审批，附上证明与支出记录。", "禁止外发含绝密内容的数据。"]
        frames = [
            request("document", [sample]), request("document", mixed),
            request("document", list(reversed(equal))), request("query", [sample, "AB-23 费用？"]),
            request("document", ["编号：[PAD] 2026\nＡＢＣ😃", sample]),
        ]
        results = self.run_worker(*frames)
        max_error = 0.0
        for frame, rows in zip(frames, results, strict=True):
            for index, row in enumerate(rows):
                prefix = PREFIX if frame["purpose"] == "query" else ""
                raw = prefix + frame["texts"][index]
                expected = self.reference([raw])[0]
                values = self.np.asarray(row["vector"])
                self.assertEqual(row["index"], index)
                self.assertEqual(values.shape, (512,))
                self.assertAlmostEqual(float(self.np.linalg.norm(values)), 1, places=5)
                self.assertEqual(row["tokens"], len(self.tokenizer.encode(raw).ids))
                self.assertFalse(row["truncated"])
                max_error = max(max_error, float(abs(expected - values).max()))
        self.assertLessEqual(max_error, 1e-6)
        original = results[0][0]["vector"]
        for result in (results[1][0], results[2][1], results[4][1]):
            self.assertEqual(result["vector"], original)
        self.assertNotEqual(results[3][0]["vector"], original)
        baseline = self.np.array(original)
        metrics = {"maxAbsVsSingle": max_error}
        for name, texts in (("dynamicPadding", mixed), ("equalLength", equal)):
            packed = self.reference(texts)[0]
            metrics[name] = {
                "cosine": float(baseline @ packed / (self.np.linalg.norm(baseline) * self.np.linalg.norm(packed))),
                "maxAbs": float(abs(baseline - packed).max()),
            }
        print(json.dumps(metrics, allow_nan=False))

    def test_truncation_and_usage(self):
        docs, queries = self.run_worker(
            request("document", ["甲" * 510, "甲" * 511]),
            request("query", ["乙" * 491, "乙" * 492]),
        )
        for rows in (docs, queries):
            self.assertEqual([(r["tokens"], r["truncated"]) for r in rows], [(512, False), (512, True)])
            self.assertEqual(rows[0]["vector"], rows[1]["vector"])

    def test_file_identity(self):
        load = MODULE["load"]
        for key in ("WEIGHTS", "VOCABULARY_SHA256"):
            with patch.dict(load.__globals__, {key: "0" * 64}), self.assertRaises(ValueError):
                load(MODELS, 1)

    def test_wrong_model_no_output(self):
        self.run_worker(request("query", ["私密原文"]) | {"modelVersion": "错误版本"}, success=False)


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]], verbosity=2)
