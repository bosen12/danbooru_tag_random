# SPDX-License-Identifier: GPL-3.0-only
"""Exercise the engine HTTP/WebSocket protocol without loading Torch or models."""
import ast
import asyncio
from io import BytesIO
from pathlib import Path
import re
import struct
import sys
from tempfile import TemporaryDirectory
from threading import Event
import unittest
import urllib.parse
from uuid import UUID, uuid4

from aiohttp import WSMsgType
from aiohttp.test_utils import TestClient, TestServer
from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from engine.api import create_app


def mochi_parsers():
    # Use the actual consumers without starting the Mochi server or loading user data.
    names = {
        "comfy_rejection_text", "comfy_exec_error_text", "parse_comfy_binary",
        "comfy_queue_where", "comfy_view_query", "first_image_src",
        "finished_image", "history_outcome", "ComfyFinished",
    }
    tree = ast.parse((ROOT / "server.py").read_bytes())
    def is_consumer(node):
        if getattr(node, "name", "") in names:
            return True
        return isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "_VIEW_TYPES" for target in node.targets
        )

    selected = ast.Module(body=[node for node in tree.body if is_consumer(node)], type_ignores=[])
    # comfy_rejection_text 會問「現在送的是不是內建引擎」（engine_active）：預設當成 ComfyUI
    result = {"re": re, "struct": struct, "urllib": urllib, "engine_active": lambda base=None: False}
    exec(compile(selected, str(ROOT / "server.py"), "exec"), result)
    return result


MOCHI = mochi_parsers()


class FakeBackend:
    def __init__(self, directory):
        self.output_dirs = {kind: directory / kind for kind in ("output", "temp", "input")}
        for path in self.output_dirs.values():
            path.mkdir()
        self.release = Event()
        self.interrupt_called = Event()

    def interrupt(self):
        self.interrupt_called.set()

    def free(self, reset_cache):
        self.freed = getattr(self, "freed", []) + [reset_cache]

    def object_info(self):
        return {
            "CheckpointLoaderSimple": {
                "input": {"required": {"ckpt_name": [["example.safetensors"]]}},
                "output": ["IMAGE"], "output_node": False,
            },
            "SaveImage": {
                "input": {"required": {"images": ["IMAGE"], "filename_prefix": ["STRING"]}},
                "output": [], "output_node": True,
            },
            "PreviewImage": {
                "input": {"required": {"images": ["IMAGE"]}},
                "output": [], "output_node": True,
            },
        }

    def folder_paths(self):
        return {"checkpoints": ["example/checkpoints"], "loras": ["example/loras"]}

    def system_stats(self):
        return {"system": {"comfyui_version": "0.45.2", "mochi_builtin_engine": True}, "devices": []}

    def execute(self, prompt, extra_data, emit, interrupted, *, output_ids):
        emit("execution_cached", {"nodes": []})
        emit("executing", {"node": "1", "display_node": "1"})
        image = Image.new("RGB", (24, 12), (45, 80, 130))
        emit("progress", {"value": 1, "max": 2, "node": "1"}, ("JPEG", image, 16))
        emit("node_finished", {"node": "1"})
        outputs = {}
        for node_id in output_ids:
            node = prompt[node_id]
            emit("executing", {"node": node_id, "display_node": node_id})
            if node["class_type"] == "SaveImage":
                prefix = node["inputs"]["filename_prefix"]
                if prefix == "fail":
                    raise RuntimeError("synthetic rendering failure")
                if prefix == "block":
                    while not self.release.wait(0.01):
                        if interrupted.is_set():
                            return outputs
                kind = "output"
            else:
                prefix = "preview"
                kind = "temp"
            blob = BytesIO()
            image.save(blob, format="PNG")
            subfolder = "category"
            directory = self.output_dirs[kind] / subfolder
            directory.mkdir(exist_ok=True)
            filename = f"{prefix}_00001_.png"
            (directory / filename).write_bytes(blob.getvalue())
            output = {"images": [{"filename": filename, "subfolder": subfolder, "type": kind}]}
            emit("executed", {"node": node_id, "display_node": node_id, "output": output})
            outputs[node_id] = output
            emit("node_finished", {"node": node_id})
        return outputs


def workflow(prefix="api_test"):
    return {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "example.safetensors"}},
        "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0], "filename_prefix": prefix}},
    }


class EngineAPITest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.backend = FakeBackend(Path(self.directory.name))
        self.addCleanup(self.backend.release.set)
        self.client = TestClient(TestServer(create_app(self.backend, cors="*")))
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()

    async def json_get(self, path):
        async with self.client.get(path) as response:
            self.assertEqual(response.status, 200)
            return await response.json()

    async def submit(self, graph=None, sid="test", **options):
        async with self.client.post("/prompt", json={"prompt": workflow() if graph is None else graph,
                                                     "client_id": sid, **options}) as response:
            return response.status, await response.json()

    async def connect(self, sid="test"):
        ws = await self.client.ws_connect(f"/ws?clientId={sid}")
        status = await ws.receive_json(timeout=5)
        self.assertEqual(status["type"], "status")
        self.assertEqual(status["data"]["sid"], sid)
        self.assertIsInstance(status["data"]["status"]["exec_info"]["queue_remaining"], int)
        return ws

    async def events_until(self, ws, predicate):
        result = []
        async with asyncio.timeout(5):
            while True:
                message = await ws.receive()
                if message.type == WSMsgType.BINARY:
                    mime, data = MOCHI["parse_comfy_binary"](message.data)
                    with Image.open(BytesIO(data)) as image:
                        result.append(("preview", (mime, image.size)))
                else:
                    self.assertEqual(message.type, WSMsgType.TEXT)
                    event = message.json()
                    result.append((event["type"], event["data"]))
                    if predicate(event["type"], event["data"]):
                        return result

    async def post_control(self, path, data):
        async with self.client.post(path, json=data) as response:
            self.assertEqual(response.status, 200)

    async def test_free_unloads_like_comfyui(self):
        # 墨池的「卸載顯存」：POST /free（unload_models／free_memory），跟 ComfyUI 一樣回 200、背景卸
        async with self.client.post("/free", json={"unload_models": True, "free_memory": True}) as response:
            self.assertEqual(response.status, 200)
        for _ in range(50):
            if getattr(self.backend, "freed", None):
                break
            await asyncio.sleep(0.02)
        self.assertEqual(self.backend.freed, [True])
        async with self.client.post("/free", json={}) as response:
            self.assertEqual(response.status, 200)
        await asyncio.sleep(0.1)
        self.assertEqual(self.backend.freed, [True], "沒要求卸載就不卸")

    async def test_upload_image_for_hires(self):
        # 墨池的 Hires：原圖 POST /upload/image（multipart，subfolder＋overwrite），LoadImage 照回傳的名字讀
        from aiohttp import FormData

        def form(name, data, overwrite="true"):
            f = FormData()
            f.add_field("subfolder", "danbooru_hires")
            f.add_field("overwrite", overwrite)
            f.add_field("image", data, filename=name, content_type="image/png")
            return f

        big = b"PNGDATA" + b"0" * (3 * 1024 * 1024)  # 超過 aiohttp 預設的 1 MB 上限
        async with self.client.post("/upload/image", data=form("hires_abc.png", big)) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(await response.json(), {"name": "hires_abc.png", "subfolder": "danbooru_hires", "type": "input"})
        saved = self.backend.output_dirs["input"] / "danbooru_hires" / "hires_abc.png"
        self.assertEqual(saved.read_bytes(), big)
        async with self.client.post("/upload/image", data=form("hires_abc.png", b"new", overwrite="false")) as response:
            self.assertEqual((await response.json())["name"], "hires_abc (1).png")
        async with self.client.post("/upload/image", data=form("../evil.png", b"x")) as response:
            name = (await response.json())["name"]
            self.assertNotIn("/", name)
            self.assertNotIn("\\", name)
        self.assertFalse((self.backend.output_dirs["input"] / "evil.png").exists())
        bad = FormData()
        bad.add_field("subfolder", "../../outside")
        bad.add_field("image", b"x", filename="x.png", content_type="image/png")
        async with self.client.post("/upload/image", data=bad) as response:
            self.assertEqual(response.status, 400)

    async def test_load_image_subfolder_passes_validation(self):
        # LoadImage 的清單只列 input 最上層；子資料夾的上傳檔照 ComfyUI 不比清單（執行時找不到才報錯）
        info = self.backend.object_info()
        info["LoadImage"] = {"input": {"required": {"image": [["top.png"], {"image_upload": True}]}}, "output": ["IMAGE", "MASK"], "output_node": False}
        self.backend.object_info = lambda: info
        graph = {
            "1": {"class_type": "LoadImage", "inputs": {"image": "danbooru_hires/hires_abc.png"}},
            "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0], "filename_prefix": "x"}},
        }
        self.backend.release.set()
        status, body = await self.submit(graph)
        self.assertEqual(status, 200, body)

    async def test_discovery_and_cors(self):
        stats = await self.json_get("/system_stats")
        self.assertEqual(stats["system"]["comfyui_version"], "0.45.2")
        self.assertTrue(stats["system"]["mochi_builtin_engine"])
        self.assertEqual(stats["devices"], [])
        info = await self.json_get("/object_info")
        self.assertEqual(set(info), {"CheckpointLoaderSimple", "SaveImage", "PreviewImage"})
        self.assertEqual(await self.json_get("/object_info/CheckpointLoaderSimple"),
                         {"CheckpointLoaderSimple": info["CheckpointLoaderSimple"]})
        self.assertEqual(info["CheckpointLoaderSimple"]["input"]["required"]["ckpt_name"][0],
                         ["example.safetensors"])
        self.assertEqual(await self.json_get("/object_info/Unknown"), {})
        self.assertEqual(await self.json_get("/internal/folder_paths"), self.backend.folder_paths())
        async with self.client.options("/prompt", headers={"Origin": "https://example.test"}) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers["Access-Control-Allow-Origin"], "*")

    async def test_success_order_history_view_and_history_cleanup(self):
        graph = workflow()
        graph["3"] = {"class_type": "PreviewImage", "inputs": {"images": ["1", 0]}}
        async with await self.connect() as ws:
            code, result = await self.submit(graph, extra_data={"api_key_comfy_org": "secret"})
            self.assertEqual(code, 200)
            self.assertEqual(set(result), {"prompt_id", "number", "node_errors"})
            self.assertEqual(result["node_errors"], {})
            self.assertEqual(result["number"], 0)
            prompt_id = result["prompt_id"]
            self.assertEqual(str(UUID(prompt_id)), prompt_id)
            events = await self.events_until(ws, lambda t, d: t == "executing" and d["node"] is None)
        core = [(event, data) for event, data in events if event != "status"]
        self.assertEqual([event for event, _ in core], [
            "execution_start", "execution_cached", "executing", "progress", "preview",
            "executing", "executed", "executing", "executed", "execution_success", "executing",
        ])
        for kind, payload in core:
            if kind != "preview":
                self.assertEqual(payload["prompt_id"], prompt_id)
        self.assertEqual(core[1][1]["nodes"], [])
        self.assertEqual(core[2][1]["display_node"], "1")
        self.assertEqual(core[3][1], {"node": "1", "value": 1, "max": 2, "prompt_id": prompt_id})
        self.assertEqual(core[4][1], ("image/jpeg", (16, 8)))
        self.assertEqual(core[-1][1], {"node": None, "prompt_id": prompt_id})
        self.assertEqual(events[-2], ("status", {"status": {"exec_info": {"queue_remaining": 0}}}))

        hist = (await self.json_get(f"/history/{prompt_id}"))[prompt_id]
        self.assertEqual(hist["prompt"][:3], [0, prompt_id, graph])
        self.assertEqual(len(hist["prompt"]), 5)
        self.assertNotIn("api_key_comfy_org", hist["prompt"][3])
        self.assertIsInstance(hist["prompt"][3]["create_time"], int)
        self.assertEqual(hist["prompt"][4], ["2", "3"])
        self.assertEqual(hist["outputs"]["2"]["images"][0]["type"], "output")
        self.assertEqual(hist["outputs"]["3"]["images"][0]["type"], "temp")
        self.assertEqual(hist["meta"]["2"], {"node_id": "2", "display_node": "2",
                                             "parent_node": None, "real_node_id": "2"})
        self.assertTrue(hist["status"]["completed"])
        self.assertEqual(hist["status"]["status_str"], "success")
        self.assertEqual([message[0] for message in hist["status"]["messages"]],
                         ["execution_start", "execution_cached", "execution_success"])
        for _, data in hist["status"]["messages"]:
            self.assertIsInstance(data["timestamp"], int)
        self.assertEqual(await self.json_get("/history?max_items=1"), {prompt_id: hist})

        for node in ("2", "3"):
            image_src = MOCHI["history_outcome"](hist, [node], None)
            self.assertTrue(image_src.startswith("/api/image?"))
            view = "/view?" + image_src.split("?", 1)[1]
            for extra, mime in (("", "image/png"), ("&preview=webp%3B85", "image/webp"),
                                ("&preview=jpeg%3B82", "image/jpeg")):
                async with self.client.get(view + extra) as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.content_type, mime)
                    with Image.open(BytesIO(await response.read())) as image:
                        self.assertEqual(image.size, (24, 12))

        await self.post_control("/history", {"delete": [prompt_id]})
        self.assertEqual(await self.json_get(f"/history/{prompt_id}"), {})
        code, result = await self.submit()
        self.assertEqual(code, 200)
        await self.wait_for_history(result["prompt_id"])
        await self.post_control("/history", {"clear": True})
        self.assertEqual(await self.json_get("/history"), {})

    async def wait_for_history(self, prompt_id):
        async with asyncio.timeout(5):
            while not (history := await self.json_get(f"/history/{prompt_id}")):
                await asyncio.sleep(0.01)
        return history[prompt_id]

    async def test_validation_errors_and_bad_view_parameters(self):
        bad = workflow()
        bad["1"]["class_type"] = "NotInstalled"
        code, result = await self.submit(bad)
        self.assertEqual(code, 400)
        self.assertEqual(result["error"]["type"], "missing_node_type")
        self.assertEqual(result["error"]["extra_info"]["node_id"], "1")
        self.assertEqual(result["error"]["extra_info"]["class_type"], "NotInstalled")
        self.assertEqual(result["node_errors"], {})
        self.assertIn("NotInstalled", MOCHI["comfy_rejection_text"](result))
        MOCHI["engine_active"] = lambda base=None: True
        try:
            # 送的是墨池內建引擎：不要叫人去 ComfyUI-Manager 裝節點，要講「開 ComfyUI」
            text = MOCHI["comfy_rejection_text"](result)
            self.assertIn("內建生圖引擎還不支援", text)
            self.assertIn("NotInstalled", text)
        finally:
            MOCHI["engine_active"] = lambda base=None: False

        bad = workflow()
        bad["1"]["inputs"]["ckpt_name"] = "missing.safetensors"
        code, result = await self.submit(bad)
        self.assertEqual(code, 400)
        self.assertEqual(result["error"]["type"], "prompt_outputs_failed_validation")
        self.assertEqual(result["node_errors"]["1"]["dependent_outputs"], ["2"])
        self.assertEqual(result["node_errors"]["1"]["errors"][0]["type"], "value_not_in_list")
        self.assertIn("missing.safetensors", MOCHI["comfy_rejection_text"](result))

        bad = workflow()
        del bad["2"]["inputs"]["images"]
        code, result = await self.submit(bad)
        self.assertEqual(code, 400)
        self.assertEqual(result["node_errors"]["2"]["errors"][0]["type"], "required_input_missing")
        self.assertEqual((await self.submit({}))[1]["error"]["type"], "prompt_no_outputs")
        self.assertEqual((await self.submit(prompt_id="alias"))[1]["error"]["type"], "invalid_prompt_id")
        supplied = str(uuid4())
        self.assertEqual((await self.submit(prompt_id=supplied))[1]["prompt_id"], supplied)
        await self.wait_for_history(supplied)
        self.assertEqual(await self.json_get("/queue"), {"queue_running": [], "queue_pending": []})

        for path, status in (
            ("/view", 404), ("/view?filename=", 400), ("/view?filename=unknown.png", 404),
            ("/view?filename=unknown.png&type=loras", 400),
            ("/view?filename=unknown.png&subfolder=..", 403),
        ):
            async with self.client.get(path) as response:
                self.assertEqual(response.status, status, path)

    async def test_fifo_delete_and_targeted_interrupt(self):
        async with await self.connect() as ws, await self.connect("observer") as observer:
            code, first = await self.submit(workflow("block"))
            self.assertEqual(code, 200)
            running = first["prompt_id"]
            await self.events_until(ws, lambda t, d: t == "executing" and d["node"] == "2")
            results = [await self.submit(workflow(f"pending_{i}")) for i in range(3)]
            self.assertTrue(all(code == 200 for code, _ in results))
            pending = [data["prompt_id"] for _, data in results]
            q = await self.json_get("/queue")
            where = MOCHI["comfy_queue_where"]
            self.assertEqual(where(q, running), "running")
            self.assertEqual([p[1] for p in q["queue_pending"]], pending)
            self.assertEqual([p[0] for p in q["queue_pending"]], [1, 2, 3])
            self.assertEqual(where(q, pending[0]), "pending")
            await self.post_control("/interrupt", {"prompt_id": pending[0]})
            self.assertFalse(self.backend.interrupt_called.is_set())
            self.assertEqual(where(await self.json_get("/queue"), running), "running")
            await self.post_control("/queue", {"delete": [running, pending[1]]})
            q = await self.json_get("/queue")
            self.assertEqual(where(q, running), "running")
            self.assertIsNone(where(q, pending[1]))
            await self.post_control("/interrupt", {"prompt_id": running})
            self.assertTrue(self.backend.interrupt_called.is_set())
            events = await self.events_until(ws, lambda t, d: t == "executing" and d["node"] is None
                                                 and d["prompt_id"] == pending[2])
            interrupted = next(data for event, data in events if event == "execution_interrupted")
            self.assertEqual(interrupted["prompt_id"], running)
            self.assertEqual(interrupted["node_id"], "2")
            self.assertEqual(interrupted["node_type"], "SaveImage")
            self.assertEqual(interrupted["executed"], ["1"])
            observed = await self.events_until(observer, lambda t, d: t == "status"
                                               and d["status"]["exec_info"]["queue_remaining"] == 0)
            self.assertEqual({event for event, _ in observed}, {"status"})
            terminal = [(typ, data["prompt_id"]) for typ, data in events
                        if typ in {"execution_success", "execution_interrupted"}]
            self.assertEqual(terminal, [("execution_interrupted", running),
                                        ("execution_success", pending[0]),
                                        ("execution_success", pending[2])])
            self.assertEqual(await self.json_get(f"/history/{pending[1]}"), {})
            hist = await self.wait_for_history(running)
            self.assertEqual(hist["status"]["status_str"], "error")
            self.assertFalse(hist["status"]["completed"])
            with self.assertRaises(MOCHI["ComfyFinished"]):
                MOCHI["history_outcome"](hist, ["2"], None)

    async def test_runtime_error_and_empty_body_interrupt(self):
        async with await self.connect() as ws:
            with self.assertLogs("engine.api", level="ERROR"):
                code, result = await self.submit(workflow("fail"))
                self.assertEqual(code, 200)
                events = await self.events_until(ws, lambda t, d: t == "executing" and d["node"] is None)
            event = next(data for typ, data in events if typ == "execution_error")
            self.assertEqual(event["node_id"], "2")
            self.assertEqual(event["node_type"], "SaveImage")
            self.assertEqual(event["executed"], ["1"])
            self.assertEqual(event["exception_type"], "RuntimeError")
            self.assertIsInstance(event["traceback"], list)
            self.assertIn("synthetic rendering failure", MOCHI["comfy_exec_error_text"](event))
            hist = await self.wait_for_history(result["prompt_id"])
            self.assertEqual(hist["status"]["messages"][-1], ["execution_error", event])
            with self.assertRaisesRegex(MOCHI["ComfyFinished"], "synthetic rendering failure"):
                MOCHI["history_outcome"](hist, ["2"], None)

            code, result = await self.submit(workflow("block"))
            self.assertEqual(code, 200)
            await self.events_until(ws, lambda t, d: t == "executing" and d["node"] == "2")
            async with self.client.post("/interrupt") as response:
                self.assertEqual(response.status, 200)
            events = await self.events_until(ws, lambda t, d: t == "executing" and d["node"] is None)
            self.assertTrue(any(t == "execution_interrupted" for t, _ in events))


if __name__ == "__main__":
    unittest.main(verbosity=2)
