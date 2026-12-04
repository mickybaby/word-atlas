# 词库后台与个人词库

使用 Node.js 22.20 或更高版本及 Rust 1.88 或更高版本。运行 `npm ci`，将 `.env.example` 复制到 `.env.local`，填入 PostgreSQL 和 RustFS 的连接信息，再运行 `npm run dev`。在线版登录后可使用图鉴及学习功能。登录后在头像菜单进入「词库管理」；只有指定管理员会看到入口。

## PostgreSQL 与 RustFS

- `ATLAS_DATABASE_URL` 指向 PostgreSQL。首次启动创建 `word_atlas` 和 `word_atlas_personal` 两个 schema。
- `ATLAS_S3_ENDPOINT` 指向 RustFS 的 S3 API 端口。使用路径式寻址，区域由 `ATLAS_S3_REGION` 设置，默认 `us-east-1`。填写访问密钥 ID 和对应的密钥值。
- `ATLAS_S3_BUCKET` 默认为 `word-atlas`。应用首次写入前检查存储桶，可在已有桶上使用具有对象读写权限的专用凭据。读取旧个人词条所引用的原图鉴媒体时，还需要对 `bundled/` 前缀的列举权限。
- 角色存于 PostgreSQL。首次升级时，`ATLAS_ADMIN_USER_ID` 指定的现有账号会保留管理员权限。
- 本地开发默认初始化 `admin`，临时密码为 `12345678`。初始管理员首次登录必须修改密码。生产首次初始化请设置至少 12 个字符的 `ATLAS_INITIAL_ADMIN_PASSWORD`，随后在后台管理账号。

用户名为 3–64 个字符，以英文字母或数字开头，可含 `. _ @ + -`，保存时转为小写。注册、后台开通账号、修改和重置密码均要求新密码为 8–128 个字符。已有 6–7 字符密码仍可用于登录和验证当前密码。

首次启动会从公共图鉴导入词条和主题。后端使用 PostgreSQL 保存业务数据，使用 RustFS 保存上传和生成的媒体。此前已迁入 PostgreSQL 的个人账号、会话和词库继续使用。

内置图鉴的媒体可用下列命令上传至 RustFS。脚本只处理还未迁移的内置素材，可在中断后继续。在线版通过 RustFS 读取图片和音频。请先完成迁移再切换流量。独立静态版使用发行版打包的媒体。

```bash
node --env-file=.env.local -e 'const p = require("node:child_process").spawnSync("npm", ["run", "migrate:media"], {stdio: "inherit"}); process.exitCode = p.status ?? 1;'
```

## 管理公共词库

- 「公共词条」显示现有词条。管理员可以新建草稿、编辑释义和例句、上传替换插画和音频，再发布或下架。
- 「主题管理」可以新建、编辑、调整排序、停用及迁移词条。停用后已有词条仍可显示原主题，新增和导入只能选已启用的主题。
- CSV 可用 `word,cefr,topic,hint`，只有 `word` 必填。主题可填名称或 ID。导入预览会标记已有词和待修正行，确认后保存新增草稿，并在「导入记录」保留结果。
- 「生成任务」用于查看进度和重试失败项。填写文本提供方后，可在编辑器中让 AI 推荐现有主题，管理员确认后应用。
- 普通用户和 VIP 会员登录后可学习、收藏和管理自己的词库。VIP 会员在个人中心和头像菜单显示徽标。
- 在线版的学习记录和偏好设置按账号存入 PostgreSQL。可在「我的学习 → 数据」导入属于当前账号的旧记录或本机偏好。独立静态版仍使用浏览器存储。
- 在线版在 PostgreSQL 保存分钟限流计数和异常访问记录。服务重启时限流窗口继续生效。计数保留约一天，超限记录和每分钟首个跨站嵌入拦截保留约 30 天。
- 用户可在「个人中心 → 账号安全」自行修改密码。密码修改、管理员重置密码、停用或调整角色会撤销对应的旧会话。
- 管理员在「用户管理」开通账号、调整角色与状态。在「注册管理」选择关闭注册、仅邀请码注册或公开注册。默认关闭。邀请码可设到期时间和使用次数，可撤销及查看使用记录。

## 在线访问控制

受保护的图鉴、媒体及个人接口需要登录。媒体接口在访问 RustFS 前拦截跨站嵌入；直接访问打包的在线词库路径会收到 404。受保护数据使用 `no-store`。登录和注册按来源 IP 限流，图鉴和媒体按账号与 IP 限流。反向代理与词光运行在同一台主机、通过回环地址连接且覆盖 `X-Real-IP` 时，可设置 `ATLAS_TRUST_LOCAL_PROXY=true`，并使用 `proxy_set_header X-Real-IP $remote_addr;`。

## 生成服务

| 服务 | 环境变量 |
|---|---|
| 文本和主题推荐 | `ATLAS_TEXT_URL`、`ATLAS_TEXT_KEY`、`ATLAS_TEXT_MODEL` |
| 插画 | `ATLAS_IMAGE_URL`、`ATLAS_IMAGE_KEY`、`ATLAS_IMAGE_MODEL` |
| 发音 | `ELEVENLABS_API_KEY`，可选 `ATLAS_VOICE_MODEL`、`ATLAS_UK_VOICE`、`ATLAS_US_VOICE` |

文本和图片使用 OpenAI 兼容接口。URL 指向 API 根路径，服务端分别追加 `/chat/completions` 和 `/images/generations`。未配置生成服务时，管理员仍可手动编辑和上传素材。

## 部署

安装 Rust 1.88 或更新版本。运行 `npm run build` 和 `npm run build:server` 后使用 `npm start`，在进程环境中配置上述变量。通过 HTTPS 反向代理提供同源访问，将 `ATLAS_ORIGIN` 设为站点完整来源。在后台「注册管理」设置注册方式。监听地址和端口默认为 `127.0.0.1:5188`，可通过 `ATLAS_HOST` 和 `PORT` 修改。子路径部署时，构建与运行使用相同的 `ATLAS_BASE`。仅托管 `dist/` 可浏览随发行版打包的静态图鉴。


## Rust 服务开发与兼容性测试

`server/Cargo.toml` 定义 Axum 服务。账号、词库、素材、生成队列和数据初始化均由 Rust 处理。现有 PostgreSQL schema、S3 对象路径和会话格式继续使用。生产运行镜像只包含 Rust 服务和前端构建产物。

`npm run dev` 从 `.env.local` 加载设置。配置了 `ATLAS_DATABASE_URL` 时会启动 Rust 和 Vite，否则只启动静态前端。要在本地使用个人导入与生成模式，请使用独立的 PostgreSQL 数据库，并设置 `ATLAS_PERSONAL_ONLY=true`。启用上传或生成素材时还需配置 RustFS。若 Rust 服务已经单独运行，可在启动 Vite 时提供 `ATLAS_RUST_DEV_URL`：

```bash
ATLAS_RUST_DEV_URL=http://127.0.0.1:5189 npm run dev
```

`npm run test:server` 会通过实际 HTTP 连接验证 Rust 和现有个人词库接口。设置 `ATLAS_TEST_DATABASE_URL` 为全新、可丢弃的 PostgreSQL 数据库，以运行账号、邀请码和学习数据测试。使用另一个空数据库 `ATLAS_TEST_CATALOG_DATABASE_URL`，同时设置 `ATLAS_TEST_S3_ENDPOINT`、`ATLAS_TEST_S3_ACCESS_KEY` 和 `ATLAS_TEST_S3_SECRET_KEY`，可验证在线图鉴、生成队列和素材上传。再设置独立的 `ATLAS_TEST_PERSONAL_DATABASE_URL` 可运行个人词库契约测试。
