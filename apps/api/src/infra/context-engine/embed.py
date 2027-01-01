"""只读本机 BGE 嵌入进程。每行处理一页，进程内只复用模型和分词器。"""

import hashlib
import json
import logging
import os
from pathlib import Path
import stat
import sys
from uuid import UUID

MODEL = "Xenova/bge-small-zh-v1.5"
WEIGHTS = "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc"
VOCABULARY_SHA256 = "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26"
INSTRUCTION = "为这个句子生成表示以用于检索相关文章："
DIMENSIONS = 512
LIMIT = 512
MIB = 1_048_576
# JSON 中控制字符最多扩为六个字节，另留固定协议及分隔符空间。
MAX_FRAME = 6 * MIB + 4096


def require(condition):
    if not condition:
        raise ValueError("本机嵌入配置、输入或输出无效")


def isolate():
    import resource

    # 必须先于原生库导入。网络隔离还应由部署环境实施。
    for key in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
                "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS", "RAYON_NUM_THREADS"):
        os.environ[key] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    os.environ["ORT_DISABLE_TELEMETRY"] = "1"
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    logging.disable(logging.CRITICAL)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    if sys.platform == "linux":
        soft, hard = resource.getrlimit(resource.RLIMIT_AS)
        limit = min(i for i in (1536 * MIB, soft, hard) if i != resource.RLIM_INFINITY)
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))

    def audit(event, args):
        if event.startswith("socket.") or event in {"subprocess.Popen", "os.system", "os.exec", "os.posix_spawn"}:
            raise PermissionError("本机嵌入禁止网络及外部命令")
        if event == "open" and args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC):
            raise PermissionError("本机嵌入禁止写入文件")

    sys.addaudithook(audit)


def verified(path, size, digest):
    # 只解析核验过的同一份字节，校验后不再按路径打开模型。
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), "rb") as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size == size)
        data = source.read(size + 1)
    require(len(data) == size and hashlib.sha256(data).hexdigest() == digest)
    return data


def load(root, threads):
    require(root.is_absolute() and 1 <= threads <= 4)
    weights = verified(root / "bge-small-zh-v1.5-model_quantized.onnx", 24_010_842, WEIGHTS)
    vocabulary = verified(root / "bge-small-zh-v1.5-tokenizer.json", 439_125, VOCABULARY_SHA256)
    import numpy as np
    import onnxruntime as ort
    import tokenizers

    ort.disable_telemetry_events()
    identity = "\n".join((
        MODEL, WEIGHTS, VOCABULARY_SHA256, f"tokenizers={tokenizers.__version__}",
        f"onnxruntime={ort.__version__}", f"numpy={np.__version__}",
        f"wordpiece:right:{LIMIT}:special-tokens",
        f"int8:independent:unpadded:cls:float32:l2:{DIMENSIONS}", INSTRUCTION,
    ))
    version = "v1-" + hashlib.sha256(identity.encode()).hexdigest()
    tokenizer = tokenizers.Tokenizer.from_buffer(vocabulary)
    tokenizer.enable_truncation(max_length=LIMIT, direction="right")
    tokenizer.no_padding()
    options = ort.SessionOptions()
    options.inter_op_num_threads = 1
    options.intra_op_num_threads = threads
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    options.log_severity_level = 4
    session = ort.InferenceSession(weights, options, providers=["CPUExecutionProvider"])

    def encode(purpose, texts):
        prefix = INSTRUCTION if purpose == "query" else ""
        items = tokenizer.encode_batch_fast([prefix + text for text in texts])
        require(len(items) == len(texts))
        rows = []
        # 此权重按张量动态量化。混批或补齐都会让同一块随其他文档变化。
        # 一次批量分词，同一会话逐行前向，只取未补齐行的 CLS，与旧单条口径一致。
        for index, item in enumerate(items):
            ids = item.ids
            args = {
                "input_ids": np.asarray([ids], dtype=np.int64),
                "attention_mask": np.asarray([item.attention_mask], dtype=np.int64),
                "token_type_ids": np.asarray([item.type_ids], dtype=np.int64),
            }
            cls = session.run(["last_hidden_state"], args)[0][0, 0]
            norm = np.linalg.norm(cls)
            require(cls.shape == (DIMENSIONS,) and np.isfinite(norm) and norm > 0)
            rows.append({
                "index": index, "tokens": len(ids), "truncated": bool(item.overflowing),
                "vector": (cls / norm).tolist(),
            })
        return rows

    return version, encode


def respond(line, version, encode):
    require(len(line) <= MAX_FRAME and line.endswith(b"\n"))
    data = json.loads(line.decode("utf-8"))
    require(type(data) is dict and set(data) == {"version", "modelVersion", "requestId", "purpose", "texts"})
    require(type(data["version"]) is int and data["version"] == 1 and data["modelVersion"] == version)
    request_id = data["requestId"]
    require(type(request_id) is str and str(UUID(request_id)) == request_id)
    purpose = data["purpose"]
    texts = data["texts"]
    require(purpose in ("query", "document") and type(texts) is list and 1 <= len(texts) <= 64)
    require(all(type(text) is str and text.strip() and "\0" not in text for text in texts))
    require(sum(len(text.encode()) for text in texts) <= MIB)
    return {
        "version": 1, "requestId": request_id, "model": MODEL, "modelVersion": version,
        "rows": encode(purpose, texts),
    }


def main():
    isolate()
    require(len(sys.argv) == 3)
    version, encode = load(Path(sys.argv[1]), int(sys.argv[2]))
    while line := sys.stdin.buffer.readline(MAX_FRAME + 1):
        result = respond(line, version, encode)
        print(json.dumps(result, allow_nan=False, separators=(",", ":")), flush=True)
        del line, result


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # 不回显原文、模型路径、运行库异常或部分结果。
        sys.exit(1)
