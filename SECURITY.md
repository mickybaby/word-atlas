# 安全与隐私 / Security and privacy

## 数据去哪里

独立静态版可直接浏览图鉴。接入 PostgreSQL 和 RustFS 的在线版需要登录。在线版的学习进度按账号存储在 PostgreSQL，静态版保存在浏览器。可以在「我的学习 → 数据」导出备份。个人词库的账号、草稿和素材由服务器存储，通过登录校验访问。选择生成内容时，所需的单词、例句或场景描述会发送给管理员配置的生成服务。

The public atlas requires no account. Learning progress lives in the browser and can be exported. Personal library accounts, drafts and media are stored on the server and require authentication. Generation sends the necessary words, examples or scenes to the providers configured by the administrator.

## 凭据 / Credentials

浏览公共图鉴、编辑词条和播放已有素材无需 API 密钥。个人词库的生成 API 凭据由后端读取，离线生成脚本也可使用 `ATLAS_SECRETS`。

- 不要使用 `VITE_*` 变量存放凭据，它们会被打包进浏览器代码。
- 公开前运行 `npm run pack:public`，它会按白名单导出并扫描凭据和个人路径。扫描是辅助手段，不能替代人工检查。
- 如果凭据意外泄露，请立刻在服务商处吊销或轮换。

## 报告问题 / Reporting

发现安全问题请通过 GitHub 私密漏洞报告（Security → Report a vulnerability）联系维护者，不要公开贴出细节。
