# 部署 / Deployment

`npm run build` 生成纯静态站点 `dist/`，公共图鉴可以放到静态托管。管理员后台、账号和内容生成需要运行 [词库后端](personal-library.md)。

## GitHub Actions 构建镜像

拉取请求和推送到 `main` 会触发 **Docker image**，构建 Linux AMD64 镜像，并使用临时 PostgreSQL 和 RustFS 验证服务启动和后端接口。运行镜像使用 Debian，包含 Rust 服务和前端静态文件。在默认分支手动运行工作流并勾选 `publish`，验证通过后会发布 AMD64 和 ARM64 镜像到 GitHub Container Registry，生成 `latest` 和 `sha-<完整提交哈希>` 标签。

要发布自己的版本标签，进入仓库 **Actions → Docker image → Run workflow**，选择默认分支，勾选 `publish`，在 `image_tag` 输入 `v1.2.0`。镜像会发布为 `ghcr.io/<仓库所有者>/<仓库名>:v1.2.0`，同一次构建也会生成 `latest` 和提交哈希标签。在自己的 fork 中运行时，镜像发布到 fork 的 GHCR 命名空间。

```bash
docker pull ghcr.io/<仓库所有者>/<仓库名>:v1.2.0
```

本地构建可运行 `docker build -t word-atlas:local .`。发布后可用以下命令启动镜像。

```bash
docker run --rm --env-file /path/to/word-atlas.env \
  -p 127.0.0.1:5188:5188 ghcr.io/mickybaby/word-atlas:latest
```

运行时从环境变量读取 PostgreSQL 和 RustFS 配置，变量名见 [.env.example](../.env.example)。初始化空数据库时设置 `ATLAS_INITIAL_ADMIN_PASSWORD`。镜像包含词库索引和界面音效，词条插画与发音由 RustFS 提供。已有部署可以沿用 PostgreSQL 数据库和 RustFS 桶。部署到子路径时，构建使用 `--build-arg ATLAS_BASE=/words/`。

## 子路径

```bash
ATLAS_BASE=/words/ npm run build
```

## 静态站的 Nginx 示例

```nginx
location ^~ /words/ {
    alias /var/www/word-atlas/;
    try_files $uri $uri/ /words/index.html;
    expires 7d;
}
```

在线版应将站点请求交给 Axum 服务处理。直出整个 `dist/` 目录会提供独立静态图鉴及其媒体文件。

## GitHub Pages

GitHub Pages 可托管独立的静态版本。在线版需要运行上述应用镜像并连接 PostgreSQL 和 RustFS。

头像支持上传最大 100 MB 的 PNG、JPEG 或 WebP，服务端将长边缩至最多 512 像素并以 WebP 存入 RustFS。若 HTTPS 反向代理限制请求体大小，请将其配置为至少 101 MiB，以容纳图片及表单。

## 体积

插画与音频合计约数百 MB。建议在 CDN 后部署，或按需只发布 `thumb/` 和部分音频。
