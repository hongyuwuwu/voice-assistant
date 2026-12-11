Use Description

1）run in the PowerShell：

	cd ".\voice-assistant"

	python -m venv .venv
	.\.venv\Scripts\python.exe -m pip install -r requirements.txt

	if (-not (Test-Path -LiteralPath .env)) { Copy-Item .env.example .env }

	notepad .env

2）Open .env and add the Key：
DASHSCOPE_API_KEY=[REDACTED] Key

3）DASHSCOPE_WORKSPACE_ID Can dont't add, use the default。

4) Save .env and run：
	.\.venv\Scripts\python.exe server.py

5）Open by chrome(or Edge or ...)：
	http://127.0.0.1:7860
