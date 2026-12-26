# 2027.05.09 南京青龙山庄园草坪婚礼 · 双人同步看板

纯静态网页（零构建步骤，开箱即用），支持直接部署到 **Cloudflare Pages** 或 **GitHub Pages**。

## 部署方式（30秒上线）

### 方式 A：Cloudflare Pages（推荐，国内访问快）
1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Pages**。
2. 选择 **直接上传（Upload assets）**，把本 `site` 文件夹整体拖进去，点击部署即可获得专属网址。
   （也可以推到 GitHub 仓库后绑定 Cloudflare Pages，构建命令留空、输出目录填 `site` 或 `/`。）

### 方式 B：GitHub Pages
1. 在 GitHub 新建一个仓库（例如 `wedding-plan`），把本文件夹内的 `index.html`、`styles.css`、`data.js`、`app.js` 上传到仓库根目录。
2. 打开仓库 **Settings → Pages → Branch** 选择 `main` / `/ (root)` 保存，1 分钟后生效。

## 与未婚妻同步的 2 种方式

1. **零配置微信一键同步链接（开箱即用）**：点右上角「同步给未婚妻」→「一键复制同步链接」发微信，对方点开即弹窗一键应用你的最新勾选、预算修改和备忘录。
2. **可选云端自动实时同步（GitHub Gist）**：在同步弹窗里填一次带 `gist` 权限的 GitHub Token，自动生成私有 Gist，再点「复制未婚妻免配置链接」私发给她，此后两台手机修改自动实时互通。
