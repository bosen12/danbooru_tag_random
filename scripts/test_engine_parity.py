#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Compare two fresh 832×1216 SDXL runs per backend, with and without a LoRA."""
from __future__ import annotations

import argparse
import copy
import http.client
import io
import json
import os
import socket
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlencode
from unittest.mock import patch

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
COMFY_PORT = 8188
COMFY_ROOT = Path(r"C:\ComfyUI\ComfyUI_windows_portable_nvidia\ComfyUI_windows_portable\ComfyUI")
DEFAULT_LORA = r"style\T-Rex_Studio_Style_-_Illustrious.safetensors"
POSITIVE = "masterpiece, best quality, scenery, mountain village, stone bridge, river, clear sky, watercolor"
SEED = 20261202
SIZE = (832, 1216)
CACHE_NONCE = "_mochi_parity_cache_nonce"
ALLOWED = {
    "GET": {"/history", "/queue", "/view", "/system_stats", "/object_info"},
    "POST": {"/prompt", "/free"},
}


def request(port, method, path, data=None, *, binary=False):
    route = path.split("?", 1)[0]
    root_route = "/" + route.split("/")[1]
    if root_route not in ALLOWED[method] or (
        route != root_route and root_route not in {"/object_info", "/history"}
    ):
        raise ValueError(f"Unapproved parity request: {method} {path}")
    body = json.dumps(data).encode("utf-8") if data is not None else None
    headers = {"Content-Type": "application/json"} if body is not None else {}
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        payload = response.read()
        if response.status != 200:
            raise RuntimeError(f"{port} {method} {path} returned {response.status}: {payload.decode('utf-8', 'replace')}")
    finally:
        conn.close()
    if binary or not payload:
        return payload if binary else None
    return json.loads(payload)


def busy(port):
    queue = request(port, "GET", "/queue")
    return bool(queue["queue_running"] or queue["queue_pending"])


def wait_idle(port, timeout):
    deadline = time.monotonic() + timeout
    reported = False
    while busy(port):
        if not reported:
            print(f"Port {port}: queue busy, waiting for running and pending jobs to finish", flush=True)
            reported = True
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Port {port}: queue did not become idle")
        time.sleep(0.5)


@contextmanager
def read_only_mochi():
    """Keep server startup and writes out of the workflow-building phase."""
    active = True

    def guard(event, args):
        if not active:
            return
        if event == "open":
            write_flags = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND
            if args[2] & write_flags:
                raise RuntimeError("Mochi attempted to open a file for writing")
        elif event in {
            "os.mkdir", "os.remove", "os.rename", "os.rmdir", "os.truncate",
            "socket.bind", "socket.connect", "subprocess.Popen",
        }:
            raise RuntimeError(f"Mochi attempted a side effect while building workflows: {event}")

    sys.addaudithook(guard)
    try:
        yield
    finally:
        active = False


def workflows_from_mochi(lora):
    classes = ("CheckpointLoaderSimple", "KSampler", "LoraLoader")
    info = {
        name: request(COMFY_PORT, "GET", f"/object_info/{name}")
        for name in classes
    }

    def object_info_only(method, path, **kwargs):
        for name in classes:
            if method == "GET" and path == f"/object_info/{name}":
                return info[name]
        raise OSError(f"Workflow preparation does not use {method} {path}")

    sys.path.insert(0, str(ROOT))
    with read_only_mochi():
        # Import the actual workflow builder. Its Windows socket patch stays
        # inside this import, and the HTTP server entry point never runs here.
        with patch.object(socket, "create_connection", socket.create_connection):
            import server
        # Restrict model lookups to the three pre-fetched standard menus and
        # local files. The LoRA Manager endpoints are outside the work order.
        with patch.object(server, "api", object_info_only), patch.object(server, "lm_checkpoints", dict):
            ckpt = server.resolve_ckpt(None)
            available = server.workflows.combo_list(info["CheckpointLoaderSimple"], "CheckpointLoaderSimple", "ckpt_name")
            if ckpt.replace("/", "\\") not in {name.replace("/", "\\") for name in available}:
                raise RuntimeError(f"Mochi's default checkpoint is absent on ComfyUI: {ckpt}")
            available_loras = server.workflows.combo_list(info["LoraLoader"], "LoraLoader", "lora_name")
            if lora not in {name.replace("/", "\\") for name in available_loras}:
                raise RuntimeError(f"SDXL LoRA is absent on ComfyUI: {lora}")
            folder, _, filename = lora.rpartition("\\")
            workflows = {
                "base": server.build_workflow(POSITIVE, *SIZE, SEED, ckpt=ckpt, rating="general"),
                "lora": server.build_workflow(
                    POSITIVE, *SIZE, SEED, ckpt=ckpt, rating="general",
                    loras=[{"folder": folder, "file": filename, "strength": 0.8}],
                ),
            }
    for name, graph in workflows.items():
        loader = node_id(graph, "CheckpointLoaderSimple")
        sampler = graph[node_id(graph, "KSampler")]["inputs"]
        print(
            f"{name}: checkpoint={graph[loader]['inputs']['ckpt_name']} "
            f"size={SIZE[0]}×{SIZE[1]} seed={sampler['seed']} steps={sampler['steps']} "
            f"cfg={sampler['cfg']} sampler={sampler['sampler_name']} scheduler={sampler['scheduler']}",
            flush=True,
        )
    lora_node = workflows["lora"][node_id(workflows["lora"], "LoraLoader")]["inputs"]
    print(f"lora: {lora_node['lora_name']} (model={lora_node['strength_model']}, clip={lora_node['strength_clip']})", flush=True)
    return workflows


def node_id(graph, class_name):
    matches = [key for key, node in graph.items() if node["class_type"] == class_name]
    if len(matches) != 1:
        raise RuntimeError(f"Expected one {class_name} node, got {matches}")
    return matches[0]


def make_runs(graphs, run_id):
    runs = {}
    for name, graph in graphs.items():
        for phase in ("warmup", "timed"):
            label = f"{name}/{phase}"
            run = copy.deepcopy(graph)
            run[node_id(run, "SaveImage")]["inputs"]["filename_prefix"] = f"mochi_engine_parity/{run_id}/{name}_{phase}"
            # ComfyUI 6e8488ef9 hashes undeclared V1 literal inputs but excludes
            # them from the node call. Prefix alone leaves the sampler cached.
            run[node_id(run, "KSampler")]["inputs"][CACHE_NONCE] = uuid.uuid4().hex
            runs[label] = run
    return runs


def render(port, backend, label, graph, timeout, client_id):
    if port != COMFY_PORT:
        wait_idle(port, timeout)
    wait_idle(COMFY_PORT, timeout)
    print(f"{backend} {label}: upstream queue empty, submitting", flush=True)
    result = request(port, "POST", "/prompt", {"prompt": graph, "client_id": client_id})
    prompt_id = result["prompt_id"]
    deadline = time.monotonic() + timeout
    next_upstream_check = 0.0
    while time.monotonic() < deadline:
        if port != COMFY_PORT and time.monotonic() >= next_upstream_check:
            if busy(COMFY_PORT):
                raise RuntimeError("ComfyUI received another job during engine rendering. Stopping the test engine.")
            next_upstream_check = time.monotonic() + 1.0
        records = request(port, "GET", f"/history/{prompt_id}")
        if prompt_id in records:
            job = records[prompt_id]
            break
        time.sleep(0.25)
    else:
        raise TimeoutError(f"{backend}: no history for {prompt_id} after {timeout}s")

    wait_idle(COMFY_PORT, timeout)
    if port != COMFY_PORT:
        wait_idle(port, timeout)
    status = job["status"]
    if status["status_str"] != "success" or not status["completed"]:
        raise RuntimeError(f"{backend} {label}: {status!r}")
    events = dict(status["messages"])
    sampler_id = node_id(graph, "KSampler")
    decode_id = node_id(graph, "VAEDecode")
    cached = events["execution_cached"]["nodes"]
    if sampler_id in cached or decode_id in cached:
        raise RuntimeError(f"{backend} {label}: sampler or decoder used cached output: {cached}")
    seconds = (events["execution_success"]["timestamp"] - events["execution_start"]["timestamp"]) / 1000
    if seconds <= 0:
        raise RuntimeError(f"{backend} {label}: invalid execution timestamps")
    images = job["outputs"][node_id(graph, "SaveImage")]["images"]
    if len(images) != 1:
        raise RuntimeError(f"{backend} {label}: expected one output, got {len(images)}")
    path = "/view?" + urlencode(images[0])
    png = request(port, "GET", path, binary=True)
    with Image.open(io.BytesIO(png)) as image:
        if image.format != "PNG" or image.size != SIZE or image.mode not in {"RGB", "RGBA"}:
            raise RuntimeError(f"{backend} {label}: unexpected image {image.format} {image.size} {image.mode}")
        pixels = np.array(image)
    loader_cached = node_id(graph, "CheckpointLoaderSimple") in cached
    print(
        f"{backend} {label}: prompt_id={prompt_id}, queue empty after completion, "
        f"{seconds:.3f} s, checkpoint node cached={loader_cached}, sampler and decoder recomputed", flush=True,
    )
    return pixels, seconds


def free_comfy_memory(timeout):
    wait_idle(COMFY_PORT, timeout)
    request(COMFY_PORT, "POST", "/free", {"unload_models": True, "free_memory": True})
    # /free only queues a worker flag. Wait for the resident CUDA allocator
    # cache to drain before starting a second process on the same GPU.
    deadline = time.monotonic() + min(timeout, 30)
    while True:
        wait_idle(COMFY_PORT, timeout)
        stats = request(COMFY_PORT, "GET", "/system_stats")
        device = next(device for device in stats["devices"] if device["type"] == "cuda")
        reserved = device["torch_vram_total"]
        if reserved <= 256 * 1024**2:
            print(f"ComfyUI /free: queue empty, torch_vram_total={reserved / 1024**2:.1f} MiB", flush=True)
            return
        if time.monotonic() >= deadline:
            raise TimeoutError(f"ComfyUI /free did not release GPU memory, torch_vram_total={reserved / 1024**2:.1f} MiB")
        time.sleep(0.5)


@contextmanager
def running_engine(comfy_root, output, timeout):
    wait_idle(COMFY_PORT, timeout)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    process = subprocess.Popen(
        [
            sys.executable, "-B", "-s", "-u", str(ROOT / "engine" / "__main__.py"),
            "--comfy-root", str(comfy_root), "--output-dir", str(output),
            "--listen", "127.0.0.1", "--port", str(port),
        ],
        cwd=ROOT,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0,
    )
    try:
        deadline = time.monotonic() + min(timeout, 120)
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError(f"Engine exited during startup: {process.returncode}")
            try:
                stats = request(port, "GET", "/system_stats")
            except OSError:
                time.sleep(0.25)
            else:
                if stats["system"].get("mochi_builtin_engine") is not True:
                    raise RuntimeError(f"Port {port} did not identify itself as the Mochi engine")
                break
        else:
            raise TimeoutError("Engine did not become ready")
        yield port
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        print(f"Engine process {process.pid} closed (exit={process.returncode})", flush=True)


def diff_pixels(a, b):
    if a.shape != b.shape:
        raise RuntimeError(f"Pixel array shapes differ: {a.shape} vs. {b.shape}")
    delta = np.abs(a.astype(np.int16) - b.astype(np.int16))
    return int(delta.max()), int(np.count_nonzero(np.any(delta != 0, axis=-1)))


def show_diff(label, difference):
    max_delta, unequal = difference
    count = SIZE[0] * SIZE[1]
    print(
        f"{label}: identical={'yes' if unequal == 0 else 'no'}, "
        f"max channel difference={max_delta}, differing pixels={unequal}/{count} ({unequal / count:.8%})",
        flush=True,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--comfy-root", type=Path, default=COMFY_ROOT)
    parser.add_argument("--lora", default=DEFAULT_LORA, help="ComfyUI dropdown path of a known SDXL LoRA")
    parser.add_argument("--timeout", type=float, default=900, help="Upper bound in seconds per queue wait or prompt")
    parser.add_argument("--prepare-only", action="store_true", help="Read menus and construct workflows without generating")
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    if not args.comfy_root.is_dir():
        parser.error("--comfy-root does not exist")
    sys.dont_write_bytecode = True
    stats = request(COMFY_PORT, "GET", "/system_stats")
    print(f"ComfyUI version: {stats['system']['comfyui_version']}", flush=True)
    graphs = workflows_from_mochi(args.lora.replace("/", "\\"))
    if args.prepare_only:
        print("Workflow preparation passed. No prompts submitted.", flush=True)
        return 0

    wait_idle(COMFY_PORT, args.timeout)
    run_id = uuid.uuid4().hex
    runs = make_runs(graphs, run_id)
    client_id = uuid.uuid4().hex
    print(f"Run ID: {run_id}", flush=True)
    comfy = {}
    baseline = {}
    for name in graphs:
        for phase in ("warmup", "timed"):
            label = f"{name}/{phase}"
            comfy[label] = render(COMFY_PORT, "ComfyUI", label, runs[label], args.timeout, client_id)
        baseline[name] = diff_pixels(comfy[f"{name}/warmup"][0], comfy[f"{name}/timed"][0])
        show_diff(f"{name} ComfyUI self-baseline", baseline[name])
        free_comfy_memory(args.timeout)

    engine = {}
    output = ROOT / "engine" / "output" / "parity"
    for name in graphs:
        # Each case gets its own model warmup, with no checkpoint or LoRA cache
        # inherited from the other case. Keep both timed prompts in-process.
        with running_engine(args.comfy_root, output, args.timeout) as port:
            for phase in ("warmup", "timed"):
                label = f"{name}/{phase}"
                engine[label] = render(port, "Engine", label, runs[label], args.timeout, client_id)

    passed = True
    for name in graphs:
        threshold = baseline[name]
        criterion = "exact" if threshold == (0, 0) else "both metrics <= ComfyUI self-baseline"
        print(f"{name}: criterion={criterion}", flush=True)
        for phase in ("warmup", "timed"):
            label = f"{name}/{phase}"
            difference = diff_pixels(comfy[label][0], engine[label][0])
            show_diff(f"{label} Engine vs ComfyUI", difference)
            passed &= all(value <= limit for value, limit in zip(difference, threshold))
        show_diff(
            f"{name} Engine self-baseline",
            diff_pixels(engine[f"{name}/warmup"][0], engine[f"{name}/timed"][0]),
        )
        timed_label = f"{name}/timed"
        print(f"{name} timed: ComfyUI {comfy[timed_label][1]:.3f} s, Engine {engine[timed_label][1]:.3f} s", flush=True)
    print("Parity PASS" if passed else "Parity FAIL", flush=True)
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())

