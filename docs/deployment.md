# 部署 / Deployment

`npm run build` 生成纯静态站点 `dist/`，公共图鉴可以放到静态托管。管理员后台、账号和内容生成需要运行 [词库后端](personal-library.md)。

## GitHub Actions 构建镜像

拉取请求和推送到 `main` 会触发 **Docker image**，构建 Linux AMD64 镜像并用临时 PostgreSQL 验证服务启动。在默认分支手动运行工作流并勾选 `publish`，验证通过后会发布 AMD64 和 ARM64 镜像到 GitHub Container Registry，生成 `latest` 和 `sha-<完整提交哈希>` 标签。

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

在线版应将站点请求交给 Node 服务处理。直出整个 `dist/` 目录会提供独立静态图鉴及其媒体文件。

## GitHub Pages

GitHub Pages 可托管独立的静态版本。在线版需要运行上述应用镜像并连接 PostgreSQL 和 RustFS。

## 体积

插画与音频合计约数百 MB。建议在 CDN 后部署，或按需只发布 `thumb/` 和部分音频。
