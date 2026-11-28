// Verluma Cedar Policy Templates（供资源实例级 ReBAC 共享动态实例化，写入 PG 前必过 cedar-wasm 校验）

// 模板 1：将指定文件资源的只读权限共享给指定用户
@id("share_resource_read")
permit (
  principal == ?principal,
  action == Verluma::Action::"resource:read",
  resource == ?resource
);

// 模板 2：将指定文件资源的读写权限共享给指定用户
@id("share_resource_write")
permit (
  principal == ?principal,
  action in [Verluma::Action::"resource:read", Verluma::Action::"resource:write"],
  resource == ?resource
);
