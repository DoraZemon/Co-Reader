"""Run a built XPI against isolated Linux Zotero and a loopback-only fixture."""

import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ADDON = "co-reader@dorazemon.github.io"
RUNNER = "testrunner@testing.local"


def message(text, *annotations):
    return {"type": "message", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": annotations}]}


class Handler(BaseHTTPRequestHandler):
    def reply(self, payload, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(payload, ensure_ascii=False).encode())

    def event(self, kind, **kwargs):
        data = json.dumps({"type": kind, **kwargs}, ensure_ascii=False)
        self.wfile.write(f"event: {kind}\r\ndata: {data}\r\n\r\n".encode())
        self.wfile.flush()

    def do_GET(self):
        if self.path == "/v1/vector_stores/vs_test/files/file-test":
            return self.reply(dict(id="file-test", vector_store_id="vs_test", status="completed"))
        if self.path == "/v1/vector_stores?limit=100":
            return self.reply(dict(data=[dict(id="vs_library", name="示例文献库", status="completed")]))
        if self.path == "/v1/models":
            return self.reply(dict(data=[dict(id="reader-test")]))
        self.reply({"error": {"message": "Unexpected GET"}}, 404)

    def do_DELETE(self):
        assert self.path in ("/v1/vector_stores/vs_test", "/v1/files/file-test")
        self.reply({"id": self.path.split("/")[-1], "deleted": True})

    def do_POST(self):
        data = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/v1/files":
            assert b"%PDF-" in data and b'filename="paper.pdf"' in data
            assert b"604800" in data and b"assistants" in data and b"/tmp/" not in data
            return self.reply({"id": "file-test", "expires_at": int(time.time()) + 604800})
        payload = json.loads(data)
        if self.path == "/v1/vector_stores":
            assert payload["file_ids"] == ["file-test"] and payload["expires_after"]["days"] == 7
            return self.reply({"id": "vs_test", "status": "in_progress"})
        if self.path == "/v1/chat/completions":
            assert "input" not in payload
            if not self.server.retried:
                self.server.retried = True
                return self.reply({"error": {"message": "mock failure"}}, 400)
            return self.reply(dict(choices=[dict(message=dict(content="兼容模式回答正常。"), finish_reason="stop")]))
        assert self.path == "/v1/responses"
        tools = payload.get("tools", [])
        if not tools:
            return self.reply(dict(status="completed", output=[message("OK")]))
        assert payload["store"] is False
        assert next(t for t in tools if t["type"] == "web_search")["filters"]["allowed_domains"] == ["example.org"]
        assert next(t for t in tools if t["type"] == "file_search")["vector_store_ids"] == ["vs_library", "vs_test"]
        url = "https://example.org/study"
        first = not any(i.get("type") == "function_call_output" for i in payload["input"])
        if first:
            assert payload["tool_choice"] == {"type": "file_search"}
            output = [
                dict(type="reasoning", id="rs_1", encrypted_content="opaque-test", summary=[]),
                dict(id="ws_1", type="web_search_call", status="completed",
                     action=dict(type="search", query="study", sources=[dict(type="url", url=url)])),
                dict(id="fs_1", type="file_search_call", status="completed", queries=["accuracy"],
                     results=[dict(filename="paper.pdf", file_id="file-test", text="92 percent accuracy.")]),
                dict(id="fc_1", call_id="call_read", status="completed", type="function_call",
                     name="read_pdf_page", arguments='{"page":1}'),
            ]
        else:
            assert "tool_choice" not in payload
            assert payload["input"][-1]["call_id"] == "call_read"
            assert "92 percent" in payload["input"][-1]["output"]
            assert "opaque-test" in str(payload["input"])
            text = "### 研究结果\n\n论文使用 **40 个样本**，报告了 **92%** 的准确率 [P.1]。文件中的数值一致。网页资料可用于核对研究背景。"
            output = [message(
                text,
                dict(type="file_citation", file_id="file-test", filename="paper.pdf", index=text.index("网页")),
                dict(type="url_citation", url=url, title="示例研究 · 方法与数据",
                     start_index=text.index("网页"), end_index=len(text)),
            )]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.end_headers()
        if first:
            self.event("response.web_search_call.searching")
            self.event("response.file_search_call.searching")
        else:
            for i in range(0, len(text), 6):
                self.event("response.output_text.delta", delta=text[i:i + 6])
                time.sleep(0.025)
        usage = dict(input_tokens=800, output_tokens=120, input_tokens_details={"cached_tokens": 200},
                     output_tokens_details={"reasoning_tokens": 40})
        self.event("response.completed", response=dict(status="completed", output=output, usage=usage))


def exercise(work, app, port):
    data = work / "home" / "Zotero"
    extensions = work / "profile" / "extensions"
    data.mkdir(parents=True)
    extensions.mkdir(parents=True)
    shutil.copytree(app, work / "app", symlinks=True)
    shutil.copyfile(ROOT / "build/co-reader.xpi", extensions / (ADDON + ".xpi"))
    settings = {
        "extensions.autoDisableScopes": 0, "extensions.enabledScopes": 5,
        "extensions.zotero.dataDir": str(data), "extensions.zotero.useDataDir": True,
        "extensions.zoteroOpenOfficeIntegration.skipInstallation": True,
        "network.proxy.type": 1, "network.proxy.no_proxies_on": "127.0.0.1, localhost",
        "network.proxy.http": "127.0.0.1", "network.proxy.http_port": 1,
        "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": 1,
    }
    for pref in ("extensions.update.enabled", "app.update.auto", "app.update.enabled",
                 "extensions.zotero.firstRun", "extensions.zotero.firstRunGuidance",
                 "extensions.zotero.firstRun2", "extensions.zotero.sync.autoSync",
                 "extensions.zotero.automaticScraperUpdates"):
        settings[pref] = False
    (extensions.parent / "user.js").write_text("".join(
        f'user_pref("{key}", {json.dumps(value)});\n' for key, value in settings.items()))
    subprocess.run(["ps2pdf", "-", "paper.pdf"], cwd=work, check=True, input=(
        b"%!PS\n/Times-Roman findfont 20 scalefont setfont\n72 760 moveto (Co-Reader sample) show\n"
        b"72 692 moveto (40 samples and 92 percent accuracy.) show\nshowpage\n"))
    manifest = {
        "manifest_version": 2, "name": "Co-Reader test runner", "author": "QA", "version": "1.0",
        "description": "Local integration test",
        "applications": {"zotero": {"id": RUNNER, "strict_min_version": "8.0",
                                    "strict_max_version": "10.*", "update_url": "https://example.invalid/update.json"}},
    }
    with zipfile.ZipFile(extensions / (RUNNER + ".xpi"), "w") as bundle:
        bundle.writestr("manifest.json", json.dumps(manifest))
        bundle.writestr("bootstrap.js", f"const work = {json.dumps(str(work))}, port = {port};\n"
                        + (HERE / "bootstrap.js").read_text())
    env = dict(os.environ, HOME=str(data.parent), XDG_CACHE_HOME=str(work / "cache"),
               XDG_CONFIG_HOME=str(work / "config"))
    env.pop("DBUS_SESSION_BUS_ADDRESS", None)
    command = ["xvfb-run", "-a", "-s", "-screen 0 1440x980x24", "timeout", "100",
               "./app/zotero", "-no-remote", "-profile", str(extensions.parent), "-purgecaches"]
    with (work / "log").open("w") as log:
        run = subprocess.run(command, cwd=work, env=env, stdout=log, stderr=log)
    result = (work / "result").read_text() if (work / "result").exists() else ""
    print(result)
    if run.returncode or "PASS\n" not in result:
        raise SystemExit("Zotero smoke test failed\n" + (work / "log").read_text(errors="replace")[-1600:])


if __name__ == "__main__":
    app = Path(os.environ.get("ZOTERO_DIR", "")).expanduser().resolve()
    if not (app / "zotero").is_file() or not (app / "app/application.ini").is_file():
        raise SystemExit("Set ZOTERO_DIR to the extracted Linux app directory containing zotero.")
    with tempfile.TemporaryDirectory(prefix="co-reader-") as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.retried = False
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            exercise(Path(tmp), app, server.server_port)
        finally:
            server.shutdown()
