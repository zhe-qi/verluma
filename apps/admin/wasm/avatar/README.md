# 头像 WASM

管理台和 API 使用仓库内的两个编译产物。日常安装、启动和打包无需 Rust。修改此目录下的 Rust 代码或依赖后，从仓库根目录执行以下命令，并同时提交源码、锁文件和两个产物。当前使用 Rust 1.92.0。

```sh
rustup target add wasm32-unknown-unknown
sh apps/admin/wasm/avatar/build.sh
```

- 管理台的 `src/features/settings/avatar/avatar.wasm` 接收裁剪区域的 RGBA8 像素。每次操作使用独立的 Worker 和 WASM 实例。先用 `alloc` 取得输入缓冲区，调用 `render` 后读取返回指针对应的正方形 RGBA8 数据。裁剪和 Lanczos3 缩放使用 fast_image_resize，旋转与镜像使用 image。无损和自定义质量都交给 jSquash 的 libwebp 编码。PNG 仅供本地下载。
- API 通过 `verify` 特性生成 `apps/api/src/infra/avatar-verify.wasm`。只解码验证单帧 WebP，允许边长为 256、512、1024 的正方形。文件上限 960 KiB，通过 multipart 传输。WebP 文件写入私有 S3 桶，用户的 image 字段只存稳定访问 URL。本人可读写头像，其他成员读取须通过 user:read 和用户数据范围检查，换图后旧 URL 立即失效，对象由删除队列回收。审计仅记录头像摘要。传 null 清空，省略时保持原值。
- 更新依赖时同步核对 `apps/admin/public/avatar-licenses.txt` 中的许可声明。
