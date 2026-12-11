使用说明

1）在 PowerShell 中执行：

	cd ".\voice-assistant"

	python -m venv .venv
	.\.venv\Scripts\python.exe -m pip install -r requirements.txt

	if (-not (Test-Path -LiteralPath .env)) { Copy-Item .env.example .env }

	notepad .env

2）在打开的 .env 中填写：
DASHSCOPE_API_KEY=[REDACTED] Key

3）DASHSCOPE_WORKSPACE_ID 可暂时留空；如果有业务空间 ID，建议填写。保存后启动：
	.\.venv\Scripts\python.exe server.py

4）浏览器打开：
	http://127.0.0.1:7860
