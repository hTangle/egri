Egri

Extract the whole folder into a writable location. Install Git first.
macOS: Double-click “Start Egri.command”.
Linux or macOS terminal: Run ./egri in this folder. You can also run ./egri /path/to/project

First launch needs internet access for npm dependencies. Without Node.js 24+ and npm,
Egri downloads and verifies a private copy for macOS or glibc Linux on arm64 or x64.
No sudo is required. Coding tasks use your separately installed, signed-in agent CLIs.

Open http://127.0.0.1:43277 and sign in with ADMIN_KEY from ~/.egri-native/.env
Keep that key private. Leave the terminal open. Press Ctrl+C to stop once tasks finish.
For upgrades, stop the old copy and extract into a new folder. Keep ~/.egri-native
for your settings and history. Set EGRI_NATIVE_HOME and EGRI_NATIVE_PORT to isolate a test.

请先安装 Git，把整个文件夹解压到可写目录。
macOS 双击“Start Egri.command”。Linux 或 macOS 可在解压目录里运行 ./egri
首次启动需联网安装运行依赖。缺少 Node.js 24+ 或 npm 时，程序会在本目录下载并校验
独立的 Node.js，支持 macOS 和 glibc Linux 的 arm64、x64。无需 sudo。
要使用编程智能体，请另外安装对应的 CLI 并登录。

打开 http://127.0.0.1:43277 ，用 ~/.egri-native/.env 中的 ADMIN_KEY 登录。
请妥善保存密钥。运行期间保持终端打开，任务结束后可按 Ctrl+C 停止。
升级时先停止旧版，再解压到新目录。保留 ~/.egri-native 即可沿用原配置和会话。
隔离试用可另设 EGRI_NATIVE_HOME 和 EGRI_NATIVE_PORT。
